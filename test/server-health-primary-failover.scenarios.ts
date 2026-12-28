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

  it("resets one candidate's health or sticky pins only after confirmation", async () => {
    const badUpstream = await startCapturedOpenAiUpstream([], (res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid token" } }));
    });
    const goodUpstream = await startCapturedOpenAiUpstream([], (res) => writeJson(res, { ok: "reset" }));
    const app = await startApp(badUpstream.url, badUpstream.url);
    const idA = await saveCodexProfile(app.url, badUpstream.url, "reset-primary-a", badUpstream.url);
    const idB = await saveCodexProfile(app.url, goodUpstream.url, "reset-primary-b", goodUpstream.url);
    const apply = await fetch(`${app.url}/api/config/profiles/apply`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ scope: "codex", profile_id: idA })
    });
    expect(apply.status).toBe(200);

    const failed = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: { ...JSON_HEADERS, "x-compactgate-session": "reset-session-a" },
      body: JSON.stringify({ model: "gpt-5.5", input: "fail on a" })
    });
    expect(failed.status).toBe(401);
    await failed.text();
    const succeeded = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: { ...JSON_HEADERS, "x-compactgate-session": "reset-session-b" },
      body: JSON.stringify({ model: "gpt-5.5", input: "succeed on b" })
    });
    expect(succeeded.status).toBe(200);
    await succeeded.text();

    const { body: before } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(before.primary_failover.candidates.find((candidate) => candidate.profile_id === idA)).toMatchObject({
      state: "quarantined",
      failures: 1,
      auth_failures: 1,
      sticky_sessions: 1
    });
    expect(before.primary_failover.candidates.find((candidate) => candidate.profile_id === idB)).toMatchObject({
      state: "healthy",
      successes: 1,
      sticky_sessions: 1
    });

    const post = (body: unknown) => fetch(`${app.url}/api/primary-failover/reset`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(body)
    });

    const missingCandidate = await post({ scope: "health", confirm: true });
    expect(missingCandidate.status).toBe(400);
    expect((await missingCandidate.json()).error).toBe("Primary failover reset requires candidate_id.");
    const badScope = await post({ candidate_id: idA, scope: "other", confirm: true });
    expect(badScope.status).toBe(400);
    expect((await badScope.json()).error).toBe("Primary failover reset scope must be health or stickiness.");
    const missingConfirm = await post({ candidate_id: idA, scope: "health" });
    expect(missingConfirm.status).toBe(400);
    expect((await missingConfirm.json()).error).toBe("Primary failover reset requires confirm: true.");
    const unknown = await post({ candidate_id: "missing", scope: "health", confirm: true });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error).toBe("Primary candidate not found.");
    const nonObject = await fetch(`${app.url}/api/primary-failover/reset`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(["not", "an", "object"])
    });
    expect(nonObject.status).toBe(400);
    expect((await nonObject.json()).error).toBe("primary failover reset body must be a JSON object.");

    const healthReset = await post({ candidate_id: idA, scope: "health", confirm: true });
    expect(healthReset.status).toBe(200);
    expect(await healthReset.json()).toEqual({
      candidate_id: idA,
      scope: "health",
      health_reset: true,
      stickiness_cleared: 0
    });
    const { body: afterHealth } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(afterHealth.primary_failover.candidates.find((candidate) => candidate.profile_id === idA)).toMatchObject({
      state: "healthy",
      successes: 0,
      failures: 0,
      auth_failures: 0,
      quarantine_until: null,
      last_result_at: null,
      model_cooldowns: [],
      sticky_sessions: 1
    });
    expect(afterHealth.primary_failover.candidates.find((candidate) => candidate.profile_id === idB)).toMatchObject({
      state: "healthy",
      successes: 1,
      sticky_sessions: 1
    });

    const stickyReset = await post({ candidate_id: idA, scope: "stickiness", confirm: true });
    expect(stickyReset.status).toBe(200);
    expect(await stickyReset.json()).toEqual({
      candidate_id: idA,
      scope: "stickiness",
      health_reset: false,
      stickiness_cleared: 1
    });
    const { body: afterSticky } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(afterSticky.primary_failover.candidates.find((candidate) => candidate.profile_id === idA)?.sticky_sessions).toBe(0);
    expect(afterSticky.primary_failover.candidates.find((candidate) => candidate.profile_id === idB)?.sticky_sessions).toBe(1);
    expect(afterSticky.scheduling_events.filter((event) => event.kind === "candidate_reset").map((event) => ({
      scope: event.scope,
      target: event.target_label,
      reset: event.reset_scope,
      health: event.health_reset,
      sticky: event.stickiness_cleared
    }))).toEqual([
      { scope: "primary", target: "reset-primary-a", reset: "stickiness", health: false, sticky: 1 },
      { scope: "primary", target: "reset-primary-a", reset: "health", health: true, sticky: 0 }
    ]);
    expect(JSON.stringify(afterSticky.scheduling_events)).not.toContain("-token");
  });

  it("forces the next request onto one profile and cancels a pending force only after confirmation", async () => {
    const upstreamA = await startCapturedOpenAiUpstream([], (res) => writeJson(res, { ok: "force-a" }));
    const upstreamB = await startCapturedOpenAiUpstream([], (res) => writeJson(res, { ok: "force-b" }));
    const app = await startApp(upstreamA.url, upstreamA.url);
    const idA = await saveCodexProfile(app.url, upstreamA.url, "force-primary-a", upstreamA.url);
    const idB = await saveCodexProfile(app.url, upstreamB.url, "force-primary-b", upstreamB.url);
    const apply = await fetch(`${app.url}/api/config/profiles/apply`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ scope: "codex", profile_id: idA })
    });
    expect(apply.status).toBe(200);

    const post = (body: unknown) => fetch(`${app.url}/api/primary-failover/force`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(body)
    });

    const nonObject = await fetch(`${app.url}/api/primary-failover/force`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(["not", "an", "object"])
    });
    expect(nonObject.status).toBe(400);
    expect((await nonObject.json()).error).toBe("primary failover force body must be a JSON object.");
    const missingProfile = await post({ confirm: true });
    expect(missingProfile.status).toBe(400);
    expect((await missingProfile.json()).error).toBe("Primary failover force requires profile_id as a string or null.");
    const badProfile = await post({ profile_id: "", confirm: true });
    expect(badProfile.status).toBe(400);
    expect((await badProfile.json()).error).toBe("Primary failover force requires profile_id as a string or null.");
    const missingConfirm = await post({ profile_id: idB });
    expect(missingConfirm.status).toBe(400);
    expect((await missingConfirm.json()).error).toBe("Primary failover force requires confirm: true.");
    const unknown = await post({ profile_id: "missing", confirm: true });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error).toBe("Primary profile not found.");

    const cancelledApply = await post({ profile_id: null, confirm: true });
    expect(cancelledApply.status).toBe(200);
    expect(await cancelledApply.json()).toEqual({
      forced_profile_id: null,
      forced_profile_name: null
    });
    const { body: afterCancelApply } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(afterCancelApply.primary_failover).toMatchObject({
      mode: "auto",
      forced_profile_id: null,
      forced_profile_name: null
    });

    const pinned = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: { ...JSON_HEADERS, "x-compactgate-session": "force-session-a" },
      body: JSON.stringify({ model: "gpt-5.5", input: "pin on a" })
    });
    expect(pinned.status).toBe(200);
    await pinned.text();
    const { body: beforeForce } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(beforeForce.primary_failover.candidates.find((candidate) => candidate.profile_id === idA)?.sticky_sessions).toBe(1);

    const force = await post({ profile_id: idB, confirm: true });
    expect(force.status).toBe(200);
    expect(await force.json()).toEqual({
      forced_profile_id: idB,
      forced_profile_name: "force-primary-b"
    });
    const { body: afterForce } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(afterForce.primary_failover).toMatchObject({
      mode: "pinned",
      forced_profile_id: idB,
      forced_profile_name: "force-primary-b"
    });
    expect(afterForce.primary_failover.candidates.find((candidate) => candidate.profile_id === idA)?.sticky_sessions).toBe(0);

    const cancel = await post({ profile_id: null, confirm: true });
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toEqual({
      forced_profile_id: null,
      forced_profile_name: null
    });
    const { body: afterCancel } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(afterCancel.primary_failover).toMatchObject({
      mode: "auto",
      forced_profile_id: null,
      forced_profile_name: null
    });

    const forced = await post({ profile_id: idB, confirm: true });
    expect(forced.status).toBe(200);
    const forcedRequest = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: { ...JSON_HEADERS, "x-compactgate-session": "force-session-b" },
      body: JSON.stringify({ model: "gpt-5.5", input: "consume force on b" })
    });
    expect(forcedRequest.status).toBe(200);
    expect(await forcedRequest.text()).toContain("force-b");
    const { body: afterRequest } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(afterRequest.primary_failover).toMatchObject({
      mode: "auto",
      forced_profile_id: null,
      forced_profile_name: null
    });
    expect(afterRequest.primary_failover.candidates.find((candidate) => candidate.profile_id === idB))
      .toMatchObject({ state: "healthy", successes: 1, failures: 0, sticky_sessions: 1 });
    expect(afterRequest.scheduling_events.filter((event) => event.scope === "primary").map((event) => ({
      kind: event.kind,
      profile: event.profile_name,
      target: event.target_label
    }))).toEqual([
      { kind: "force_consumed", profile: "force-primary-b", target: "force-primary-b" },
      { kind: "force_set", profile: "force-primary-b", target: null },
      { kind: "force_cancelled", profile: "force-primary-b", target: null },
      { kind: "force_set", profile: "force-primary-b", target: null },
      { kind: "force_cancelled", profile: "force-primary-a", target: null },
      { kind: "force_set", profile: "force-primary-a", target: null }
    ]);
    expect(JSON.stringify(afterRequest.scheduling_events)).not.toContain("-token");
  });
});
