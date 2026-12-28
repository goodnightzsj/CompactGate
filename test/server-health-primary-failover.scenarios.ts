import { describe, expect, it } from "vitest";
import type { HealthResponse } from "../src/shared/types.js";
import { fetchJson, startApp } from "./helpers/server-test-utils.js";
import {
  JSON_HEADERS,
  saveCodexProfile,
  startCapturedOpenAiUpstream,
  writeJson
} from "./server-openai-failover-helpers.js";

describe("health primary failover snapshot", () => {
  it("reports an empty candidate list before any Codex profile exists", async () => {
    const app = await startApp();
    const { body } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(body.primary_failover).toEqual({
      mode: "auto",
      auto_schedule: true,
      forced_profile_id: null,
      forced_profile_name: null,
      candidates: []
    });
  });

  it("lists saved Codex profiles, shows the pending force, then returns to auto after one request", async () => {
    const upstream = await startCapturedOpenAiUpstream([], (res) => writeJson(res, { ok: "health" }));
    const app = await startApp(upstream.url, upstream.url);
    const first = await saveCodexProfile(app.url, upstream.url, "health-primary-a", upstream.url);
    const second = await saveCodexProfile(app.url, upstream.url, "health-primary-b", upstream.url);
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    const apply = await fetch(`${app.url}/api/config/profiles/apply`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ scope: "codex", profile_id: second })
    });
    expect(apply.status).toBe(200);

    const { body: applied } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(applied.primary_failover).toMatchObject({
      mode: "pinned",
      auto_schedule: true,
      forced_profile_id: second,
      forced_profile_name: "health-primary-b"
    });
    expect(applied.primary_failover.candidates.map((candidate) => ({
      profile_id: candidate.profile_id,
      profile_name: candidate.profile_name,
      active: candidate.active,
      state: candidate.state,
      in_flight: candidate.in_flight,
      sticky_sessions: candidate.sticky_sessions,
      model_cooldowns: candidate.model_cooldowns
    }))).toEqual([
      { profile_id: second, profile_name: "health-primary-b", active: true, state: "healthy", in_flight: 0, sticky_sessions: 0, model_cooldowns: [] },
      { profile_id: first, profile_name: "health-primary-a", active: false, state: "healthy", in_flight: 0, sticky_sessions: 0, model_cooldowns: [] }
    ]);
    expect(JSON.stringify(applied.primary_failover)).not.toContain("-token");

    const request = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ model: "gpt-5.5", input: "consume forced selection" })
    });
    expect(request.status).toBe(200);
    await request.text();

    const { body: after } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(after.primary_failover).toMatchObject({
      mode: "auto",
      forced_profile_id: null,
      forced_profile_name: null
    });
    expect(after.primary_failover.candidates.find((candidate) => candidate.profile_id === second))
      .toMatchObject({ state: "healthy", successes: 1, failures: 0, last_result_at: expect.any(String) });
  });
});
