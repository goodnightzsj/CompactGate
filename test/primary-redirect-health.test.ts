import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { PrimaryFailoverState } from "../src/server/primary-failover.js";
import { classifyPrimaryRouteResult } from "../src/server/primary-failover-result.js";
import { captureBody, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([301, 302, 303, 304, 307, 308])("does not classify HTTP %s as a completed model success", status => {
  expect(classifyPrimaryRouteResult({ status, errorSummary: null, streamOutcome: "success" })).toBe("transient");
});

it.each([200, 302])("does not erase accumulated model failures with HTTP %s", status => {
  const config = structuredClone(DEFAULT_CONFIG);
  config.profile_scopes = { codex: { active_profile_id: "a", profiles: ["a", "b"].map(id => ({
    id, name: id, created_at: "", updated_at: "", config: { primary: { ...config.primary, api_key: `synthetic-${id}` }, compact: config.compact }
  })) } };
  const state = new PrimaryFailoverState({ now: () => 1000, random: () => 0 });
  const record = (code: number) => {
    const selection = state.preview(config);
    state.reserveSelection(selection, true);
    state.recordResult(selection, { status: code, errorSummary: code === 500 ? "Upstream unavailable" : null, streamOutcome: code === 500 ? "upstream_http_error" : "success" });
    return selection.profileId;
  };
  for (let i = 0; i < 10; i++) expect(record(500)).toBe("a");
  expect(record(status)).toBe("a");
  record(500);
  expect(state.preview(config).profileId).toBe(status === 200 ? "a" : "b");
});

it("does not keep routing a repeatedly redirecting model as healthy", async () => {
  const seen: string[] = [];
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    const key = String(req.headers.authorization);
    seen.push(key);
    if (key === "Bearer synthetic-a") {
      res.writeHead(302, { "content-type": "text/plain", location: "/unavailable" });
      res.end("Synthetic generation endpoint moved.");
    } else writeJsonResponse(res, { id: "resp_b", status: "completed", output: [] });
  });
  const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key_env: "", api_key: "synthetic-a" };
  const app = await startApp(upstream.url, undefined, { primary, primary_failover: { auto_schedule: true }, profile_scopes: { codex: {
    active_profile_id: "a", profiles: ["a", "b"].map(id => ({ id, name: id, config: { primary: { ...primary, api_key: `synthetic-${id}` } } }))
  } } });
  for (let i = 0; i < 12; i++) {
    const response = await fetch(app.url + "/v1/responses", { method: "POST", redirect: "manual",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "synthetic", input: "Answer." }) });
    await response.text();
    await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  }
  expect(seen.at(-1)).toBe("Bearer synthetic-b");
});
