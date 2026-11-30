import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { classifyPrimaryRouteResult, primaryRouteRequestContextFromBody } from "../src/server/primary-failover.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  ["GET", "/v1/responses/resp_deleted", "request_shape"],
  ["GET", "/v1/responses/resp_deleted/input_items?limit=20", "request_shape"],
  ["DELETE", "/v1/responses/resp_deleted", "request_shape"],
  ["POST", "/v1/responses/resp_deleted/cancel", "request_shape"],
  ["POST", "/v1/conversations/conv_missing", "request_shape"],
  ["GET", "/v1/conversations/conv_missing/items?limit=20", "request_shape"],
  ["DELETE", "/v1/conversations/conv_missing/items/item_missing", "request_shape"],
  ["POST", "/v1/conversations", "transient"],
  ["POST", "/v1/responses", "transient"],
  ["POST", "/v1/responses/compact", "transient"],
  ["GET", "/v1/responses/compact", "transient"],
  ["POST", "/v1/responses/resp_deleted", "transient"]
])("classifies a non-model 404 for %s %s as %s", (method, endpoint, category) => {
  const context = primaryRouteRequestContextFromBody(
    Buffer.from(JSON.stringify({ previous_response_id: "resp_deleted" })), {},
    new URL(endpoint, "http://localhost").pathname, "primary", method
  );
  expect(classifyPrimaryRouteResult({ status: 404, errorSummary: "Not found" }, context)).toBe(category);
  expect(classifyPrimaryRouteResult({ status: 404, errorSummary: "Invalid API key" }, context)).toBe("auth");
  expect(classifyPrimaryRouteResult({ status: 404, errorSummary: "Insufficient balance" }, context)).toBe("quota");
  expect(classifyPrimaryRouteResult({ status: 404, errorSummary: "Model not found" }, context)).toBe("model_incompatible");
});

it.each([
  { status: 400, kind: "resource", fallback: false },
  { status: 404, kind: "resource", fallback: false },
  { status: 422, kind: "resource", fallback: false },
  { status: 401, kind: "resource", fallback: true },
  { status: 429, kind: "resource", fallback: true },
  { status: 503, kind: "resource", fallback: true },
  { status: 404, kind: "model", fallback: true }
] as const)("classifies $kind HTTP $status health (fallback=$fallback)", async ({ status, kind, fallback }) => {
  const keys: string[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const text = await captureBody(req);
    const body = text ? JSON.parse(text) : {};
    keys.push(String(req.headers.authorization));
    if (req.method === "GET" || body.input === "failure") {
      if (status === 429) res.setHeader("retry-after", "600");
      writeJsonResponse(res, { error: { message: kind === "model" ? "model synthetic not found" : "Response 'resp_deleted' not found.", type: "invalid_request_error", param: kind === "model" ? "model" : "response_id" } }, status);
      return;
    }
    writeJsonResponse(res, { id: "resp_ok", object: "response", status: "completed", model: "synthetic", output: [] });
  });
  const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "fill_first",
    api_keys: ["first", "second"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) };
  vi.spyOn(Math, "random").mockReturnValue(0);
  const app = await startApp(upstream.url, undefined, { primary, primary_failover: { auto_schedule: true },
    profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary, compact: DEFAULT_CONFIG.compact } }] } } });
  const settled = async (response: Response) => {
    await response.text();
    await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
  };
  for (let i = 0; i < (status === 401 || status === 429 ? 1 : 11); i++) {
    const response = kind === "model"
      ? await postJson(app.url, "/v1/responses", { model: "synthetic", input: "failure" })
      : await fetch(`${app.url}/v1/responses/resp_deleted`);
    expect(response.status).toBe(status);
    await settled(response);
  }
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "unrelated successful request" });
  expect(response.status).toBe(200);
  await settled(response);
  expect(keys.at(-1)).toBe(fallback ? "Bearer synthetic-second" : "Bearer synthetic-first");
});
