import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { classifyPrimaryRouteResult } from "../src/server/primary-failover-result.js";
import { PrimaryFailoverState } from "../src/server/primary-failover.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([
  ["invalid_api_key", "auth"], ["authentication_error", "auth"], ["insufficient_quota", "quota"],
  ["billing_hard_limit_reached", "quota"], ["upstream_unavailable", "transient"]
])("uses structured %s evidence", (code, expected) => {
  expect(classifyPrimaryRouteResult({ status: 503, errorSummary: "Request failed.",
    responseBody: Buffer.from(JSON.stringify({ error: { code, message: "Request failed." } })) })).toBe(expected);
});

it.each(["authentication=ok", "billing=ok", "auth_token=valid"])("ignores a diagnostic label: %s", label => {
  expect(classifyPrimaryRouteResult({ status: 503, errorSummary: `Upstream unavailable [${label}]` })).toBe("transient");
});

it.each([
  ["Authentication service temporarily unavailable", "transient"],
  ["Billing service temporarily unavailable", "transient"],
  ["Unable to refresh auth token: upstream timeout", "transient"],
  ["Invalid API key", "auth"],
  ["Insufficient balance", "quota"]
])("classifies affirmative credential evidence rather than a subsystem noun: %s", (message, category) => {
  expect(classifyPrimaryRouteResult({ status: 503,
    errorSummary: `Upstream returned HTTP 503: ${message}`,
    responseBody: Buffer.from(JSON.stringify({ error: { code: "upstream_unavailable", message } })),
    responseHeaders: { "content-type": "application/json" }
  })).toBe(category);
});

it.each(["Authentication service temporarily unavailable", "Billing service temporarily unavailable"])(
  "keeps an established session after a single temporary subsystem failure: %s", async message => {
    const used: string[] = [];
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      used.push(String(req.headers.authorization));
      writeJsonResponse(res, used.length === 2 ? { error: { code: "upstream_unavailable", message } }
        : { id: `resp_fixture_${used.length}`, status: "completed", output: [] }, used.length === 2 ? 503 : 200);
    });
    const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "",
      api_keys: ["a", "b"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) };
    const app = await startApp(upstream.url, undefined, { primary, primary_failover: { auto_schedule: true },
      profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary } }] } } });
    const statuses: number[] = [];
    for (let index = 0; index < 3; index++) {
      const response = await postJson(app.url, "/v1/responses", { model: "fixture", input: "continue" },
        { "x-compactgate-session": "same-session" });
      statuses.push(response.status);
      await response.text();
      await waitForLogEntry(app.url, log => log.request_id === response.headers.get("x-compactgate-request-id"));
    }
    expect(statuses).toEqual([200, 503, 200]);
    expect(used).toEqual(Array(3).fill("Bearer synthetic-a"));
  });

it.each(["Authentication service temporarily unavailable", "Billing service temporarily unavailable", "Upstream temporarily unavailable"])(
  "does not turn one temporary error into thirty minutes of account quarantine: %s", message => {
    let now = 0;
    const state = new PrimaryFailoverState({ now: () => now, random: () => 0 });
    const config = structuredClone(DEFAULT_CONFIG);
    config.primary.api_key = "";
    config.primary.api_key_env = "";
    config.primary.api_keys = ["a", "b"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true }));
    config.primary_failover.auto_schedule = true;
    config.profile_scopes = { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool",
      created_at: "", updated_at: "", config: { primary: config.primary, compact: config.compact } }] } };
    const first = state.preview(config, { model: "fixture" });
    expect(first.keyId).toBe("a");
    state.reserveSelection(first, true);
    state.recordResult(first, { status: 503, errorSummary: message });
    const choices = [61_000, 29 * 60_000, 31 * 60_000].map(time => {
      now = time;
      return state.preview(config, { model: "fixture" }).keyId;
    });
    expect(choices).toEqual(["a", "a", "a"]);
  });
