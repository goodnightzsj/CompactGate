import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { primaryRouteRequestContextFromBody } from "../src/server/primary-failover-context.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

it.each(["continuation", "GET", "DELETE", "cancel", "input_items"] as const)(
  "keeps a response resource on its producing key: %s", async operation => {
    const seen: Array<{ method: string; path: string; key: string }> = [];
    let owner = "";
    const responseId = "resp_synthetic_owned";
    const upstream = await startUpstream(async (req, res) => {
      const bodyText = await captureBody(req);
      const body = bodyText ? JSON.parse(bodyText) : {};
      const key = String(req.headers.authorization);
      const path = req.url ?? "";
      seen.push({ method: req.method ?? "", path, key });
      const reference = path.includes(responseId) || body.previous_response_id === responseId;
      if (reference && key !== owner) {
        writeJsonResponse(res, { error: { message: "Response not found in this account.", type: "invalid_request_error" } }, 404);
        return;
      }
      if (!reference) owner = key;
      if (reference && operation === "input_items") {
        writeJsonResponse(res, { object: "list", data: [], has_more: false });
        return;
      }
      if (reference && operation === "DELETE") {
        writeJsonResponse(res, { id: responseId, object: "response", deleted: true });
        return;
      }
      writeJsonResponse(res, { id: responseId, object: "response",
        status: operation === "cancel" ? reference ? "cancelled" : "in_progress" : "completed",
        model: "synthetic", output: [] });
    });
    const primary = {
      ...DEFAULT_CONFIG.primary,
      base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "spread",
      api_keys: ["first", "second"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true }))
    };
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const app = await startApp(upstream.url, undefined, {
      primary, primary_failover: { auto_schedule: true },
      profile_scopes: { codex: { active_profile_id: "pool", profiles: [{
        id: "pool", name: "Synthetic pool", config: { primary, compact: DEFAULT_CONFIG.compact }
      }] } }
    });
    const created = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "create", store: true,
      ...(operation === "cancel" ? { background: true } : {}) });
    expect(created.status).toBe(200);
    expect(await created.json()).toHaveProperty("id", responseId);
    await waitForLogEntry(app.url, entry => entry.request_id === created.headers.get("x-compactgate-request-id"));
    expect(owner).toBe("Bearer synthetic-first");
    random.mockReturnValue(0.99);
    const result = operation === "continuation"
      ? await postJson(app.url, "/v1/responses", { model: "synthetic", input: "next", previous_response_id: responseId })
      : operation === "cancel"
        ? await postJson(app.url, `/v1/responses/${responseId}/cancel`, {})
        : operation === "input_items"
          ? await fetch(`${app.url}/v1/responses/${responseId}/input_items?limit=5`)
        : await fetch(`${app.url}/v1/responses/${responseId}`, { method: operation });
    const resultBody = await result.text();
    expect(seen).toHaveLength(2);
    expect({ status: result.status, key: seen[1].key, body: resultBody }).toMatchObject({
      status: 200, key: owner
    });
  }
);

it.each([
  ["GET", "/responses/resp_%66irst", "resp_first"],
  ["DELETE", "/v1/responses/resp_first", "resp_first"],
  ["POST", "/responses/resp_first/cancel", "resp_first"],
  ["GET", "/responses/resp_first/input_items", "resp_first"],
  ["POST", "/responses/resp_first", null],
  ["GET", "/responses/compact", null],
  ["GET", "/responses/input_tokens", null],
  ["POST", "/responses/compact", null],
  ["POST", "/responses/input_tokens", null],
  ["DELETE", "/responses/resp_first/cancel", null],
  ["GET", "/responses/resp_first/cancel", null],
  ["GET", "/responses/resp_first/other", null],
  ["GET", "/responses/%invalid", null],
  ["GET", "/responses", null]
] as const)("uses only supported resource paths: %s %s", (method, path, expected) => {
  const context = primaryRouteRequestContextFromBody(Buffer.alloc(0), {}, path, "primary", method);
  expect(context.previousResponseId).toBe(expected);
});

it("uses a resource's path identity before an unrelated body continuation", () => {
  const context = primaryRouteRequestContextFromBody(Buffer.from('{"previous_response_id":"resp_other"}'), {},
    "/responses/resp_owner/cancel", "primary", "POST");
  expect(context.previousResponseId).toBe("resp_owner");
});

it("previews the resource owner without changing the active profile", async () => {
  const seen: string[] = [];
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    seen.push(req.url ?? "");
    writeJsonResponse(res, { id: "resp_preview", status: "completed", output: [] });
  });
  const upstreamOrigin = new URL(upstream.url).origin;
  const profiles = ["first", "second"].map(id => ({ id, name: id, config: {
    primary: { ...DEFAULT_CONFIG.primary, base_url: `${upstreamOrigin}/${id}/v1`, api_key: `synthetic-${id}` },
    compact: DEFAULT_CONFIG.compact
  } }));
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  const app = await startApp(undefined, undefined, { primary: profiles[0].config.primary,
    primary_failover: { auto_schedule: true }, profile_scopes: { codex: { active_profile_id: "first", profiles } } });
  const created = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "create", store: true });
  await created.text();
  await waitForLogEntry(app.url, entry => entry.request_id === created.headers.get("x-compactgate-request-id"));
  random.mockReturnValue(0.99);
  const before = app.config.revision;
  const preview = await postJson(app.url, "/api/test-route", { method: "GET", path: "/v1/responses/resp_preview" });
  expect(await preview.json()).toMatchObject({ upstream_url: `${upstreamOrigin}/first/v1/responses/resp_preview` });
  expect(app.config.revision).toBe(before);
  const fetched = await fetch(`${app.url}/v1/responses/resp_preview`);
  await fetched.text();
  expect(seen).toEqual(["/first/v1/responses", "/first/v1/responses/resp_preview"]);
});
