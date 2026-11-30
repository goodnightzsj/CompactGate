import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

it.each(["GET", "DELETE", "cancel", "input_items", "continuation"] as const)(
  "preserves a response owner after a failed %s cooldown fallback", async operation => {
  const seen: Array<{ path: string; key: string }> = [];
  const responseId = "resp_synthetic_owned";
  const upstream = await startUpstream(async (req, res) => {
    const text = await captureBody(req);
    const body = text ? JSON.parse(text) : {};
    const key = String(req.headers.authorization);
    const path = req.url ?? "";
    seen.push({ path, key });
    if (body.input === "rate-limit") {
      res.setHeader("retry-after", "0.2");
      writeJsonResponse(res, { error: { message: "Synthetic temporary rate limit" } }, 429);
    } else if ((path.includes(responseId) || body.previous_response_id === responseId) && key !== "Bearer synthetic-first") {
      writeJsonResponse(res, { error: { message: "Response not found in this account.", type: "invalid_request_error" } }, 404);
    } else {
      writeJsonResponse(res, { id: responseId, object: "response", status: "completed", model: "synthetic", output: [] });
    }
  });
  const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "spread",
    api_keys: ["first", "second"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) };
  vi.spyOn(Math, "random").mockReturnValue(0);
  const app = await startApp(upstream.url, undefined, { primary, primary_failover: { auto_schedule: true },
    profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Synthetic pool",
      config: { primary, compact: DEFAULT_CONFIG.compact } }] } } });
  async function settled(response: Response) {
    await response.text();
    await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
  }
  const created = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "create" });
  expect(created.status).toBe(200);
  await settled(created);
  const limited = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "rate-limit" });
  expect(limited.status).toBe(429);
  await settled(limited);
  const resourceRequest = () => operation === "continuation"
    ? postJson(app.url, "/v1/responses", { model: "synthetic", input: "next", previous_response_id: responseId })
    : operation === "cancel"
      ? postJson(app.url, `/v1/responses/${responseId}/cancel`, {})
      : fetch(`${app.url}/v1/responses/${responseId}${operation === "input_items" ? "/input_items" : ""}`,
          { method: operation === "DELETE" ? "DELETE" : "GET" });
  const fallback = await resourceRequest();
  expect(fallback.status).toBe(404);
  await settled(fallback);
  expect(seen.at(-1)?.key).toBe("Bearer synthetic-second");
  await new Promise(resolve => setTimeout(resolve, 250));
  const recovered = await resourceRequest();
  await settled(recovered);
  expect({ status: recovered.status, key: seen.at(-1)?.key }).toEqual({ status: 200, key: "Bearer synthetic-first" });
});
