import { afterEach, expect, it, vi } from "vitest";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashProviderStateIdentity } from "../src/server/provider-state-binding.js";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

const cases = ["GET", "DELETE", "cancel", "input_items", "continuation"].flatMap(operation =>
  [false, true].map(sessionHeader => ({ operation, sessionHeader, resourceFails: false })));
cases.push(...[false, true].map(sessionHeader => ({ operation: "GET", sessionHeader, resourceFails: true })));
it.each(cases)
  ("keeps generation session after historical $operation, sessionHeader=$sessionHeader, resourceFails=$resourceFails", async ({ operation, sessionHeader, resourceFails }) => {
  const seen: Array<{ action: string; key: string }> = [];
  const upstream = await startUpstream(async (req, res) => {
    const raw = await captureBody(req);
    const body = raw ? JSON.parse(raw) : {};
    const action = req.url?.includes("resp_old") ? "resource" : body.input;
    seen.push({ action, key: String(req.headers.authorization) });
    if (action === "limit") {
      res.setHeader("retry-after", "0.2");
      writeJsonResponse(res, { error: { message: "Synthetic rate limit" } }, 429);
    } else if (action === "resource" && resourceFails) {
      writeJsonResponse(res, { error: { message: "Response not found in this account." } }, 404);
    } else if (action === "resource" && operation === "input_items") {
      writeJsonResponse(res, { object: "list", data: [], has_more: false });
    } else {
      writeJsonResponse(res, { id: action === "resource" ? "resp_old" : `resp_${action}`,
        object: "response", status: "completed", output: [] });
    }
  });
  const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "fill_first",
    api_keys: ["first", "second"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) };
  vi.spyOn(Math, "random").mockReturnValue(0);
  const app = await startApp(upstream.url, undefined, { primary, primary_failover: { auto_schedule: true },
    profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary, compact: DEFAULT_CONFIG.compact } }] } } });
  const session = { "x-compactgate-session": "same-session" };
  const send = (input: string, headers = session) => postJson(app.url, "/v1/responses", { model: "synthetic", input }, headers);
  const settle = async (response: Response, status = 200) => {
    expect(response.status).toBe(status);
    await response.text();
    await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
  };
  await settle(await send("old"));
  await settle(await send("limit", { "x-compactgate-session": "unrelated" }), 429);
  await settle(await send("newer"));
  expect(seen.at(-1)).toEqual({ action: "newer", key: "Bearer synthetic-second" });
  const sessionDomain = () => {
    const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"), { readOnly: true });
    try {
      return db.prepare("SELECT state_domain_id FROM provider_state_bindings WHERE identity_hash=?")
        .get(hashProviderStateIdentity("session", session["x-compactgate-session"]))?.state_domain_id;
    } finally { db.close(); }
  };
  const migratedDomain = sessionDomain();
  expect(migratedDomain).toEqual(expect.any(String));
  const realNow = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => realNow() + 1000);
  const headers = sessionHeader ? session : {};
  const historical = operation === "continuation"
    ? await postJson(app.url, "/v1/responses", { model: "synthetic", input: "continue", previous_response_id: "resp_old" }, headers)
    : operation === "cancel"
      ? await postJson(app.url, "/v1/responses/resp_old/cancel", {}, headers)
      : await fetch(`${app.url}/v1/responses/resp_old${operation === "input_items" ? "/input_items" : ""}`,
          { method: operation === "DELETE" ? "DELETE" : "GET", headers });
  await settle(historical, resourceFails ? 404 : 200);
  expect(seen.at(-1)?.key).toBe("Bearer synthetic-first");
  if (operation !== "continuation" || !sessionHeader) expect.soft(sessionDomain()).toBe(migratedDomain);
  await settle(await send("next"));
  const expected = operation === "continuation" && sessionHeader ? "first" : "second";
  expect(seen.at(-1)).toEqual({ action: "next", key: `Bearer synthetic-${expected}` });
});
