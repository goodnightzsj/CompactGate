import { describe, expect, it } from "vitest";
import type { HealthResponse, PublicConfig } from "../src/shared/types.js";
import { fetchJson, startApp, startClaudeUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const JSON_HEADERS = { "content-type": "application/json" };

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition.");
}

async function startGatedUpstream() {
  const state = {
    requests: [] as Array<{ path: string; model: string | null }>,
    active: 0,
    maxActive: 0,
    pending: [] as Array<() => void>
  };
  const upstream = await startClaudeUpstream((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* synthetic */ }
      const model = typeof parsed.model === "string" ? parsed.model : null;
      const path = req.url ?? "";
      state.requests.push({ path, model });
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      const finish = () => {
        state.active -= 1;
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify(path.includes("/messages")
          ? {
              id: "msg_synthetic", type: "message", role: "assistant", model,
              content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
              usage: { input_tokens: 1, output_tokens: 1 }
            }
          : {
              id: "resp_synthetic", object: "response", status: "completed", model,
              output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
            }));
      };
      if (body.includes("hold")) state.pending.push(finish);
      else finish();
    });
  });
  return {
    upstream,
    state,
    releaseNext: () => state.pending.shift()?.()
  };
}

function postResponses(url: string, model: string, hold = false) {
  return fetch(`${url}/v1/responses`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ model, input: hold ? "hold" : "hi" })
  });
}

function postClaude(url: string, model: string, hold = false) {
  return fetch(`${url}/anthropic/v1/messages`, {
    method: "POST",
    headers: { ...JSON_HEADERS, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      messages: [{ role: "user", content: hold ? "hold" : "hi" }]
    })
  });
}

async function applyCodexAdmissionProfile(appUrl: string, upstreamUrl: string, admission: Record<string, number>) {
  const saved = await fetchJson<PublicConfig>(`${appUrl}/api/config/profiles`, "POST", {
    scope: "codex",
    name: "Admission profile",
    config: {
      primary: {
        base_url: `${upstreamUrl}/v1`,
        api_key: "",
        api_key_env: "",
        api_keys: [{
          id: "k1",
          label: "alpha",
          api_key: "synthetic-1",
          enabled: true,
          admission
        }]
      },
      compact: { base_url: `${upstreamUrl}/v1`, api_key: "synthetic-key", api_key_env: "" }
    }
  });
  expect(saved.response.status).toBe(200);
  const profile = saved.body.profiles.find((candidate) => candidate.name === "Admission profile");
  expect(profile).toBeTruthy();
  const applied = await fetchJson<PublicConfig>(`${appUrl}/api/config/profiles/apply`, "POST", {
    scope: "codex",
    profile_id: profile!.id
  });
  expect(applied.response.status).toBe(200);
  return profile!.id;
}

describe("bounded admission control", () => {
  it("queues OpenAI primary requests FIFO, rejects a full queue locally, and never exceeds max_in_flight", async () => {
    const { upstream, state, releaseNext } = await startGatedUpstream();
    const app = await startApp(`${upstream.url}/v1`, undefined, {
      primary: { api_key: "synthetic-key", api_key_env: "" }
    });
    await applyCodexAdmissionProfile(app.url, upstream.url, { max_in_flight: 1, max_pending: 1, max_wait_ms: 2_000 });

    const first = postResponses(app.url, "gpt-hold", true);
    await waitFor(() => state.requests.length === 1);
    const second = postResponses(app.url, "gpt-second");
    await waitFor(async () => {
      const { body } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
      return body.primary_failover.candidates.some((candidate) =>
        candidate.queued === 1 &&
        candidate.admission?.max_in_flight === 1 &&
        candidate.admission.max_pending === 1 &&
        candidate.admission.max_wait_ms === 2_000);
    });

    const third = await postResponses(app.url, "gpt-third");
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBe("1");
    const thirdBody = await third.json() as { error: { type: string; code: string; message: string } };
    expect(thirdBody.error).toMatchObject({ type: "rate_limit_error", code: "admission_queue_full" });
    expect(thirdBody.error.message).toContain('key "alpha"');
    expect(state.requests).toHaveLength(1);
    expect(state.maxActive).toBe(1);

    releaseNext();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(state.requests.map((request) => request.model)).toEqual(["gpt-hold", "gpt-second"]);
    expect(state.maxActive).toBe(1);
    const { body: health } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(health.primary_failover.candidates[0]).toMatchObject({ in_flight: 0 });
    expect(health.primary_failover.candidates[0].queued ?? 0).toBe(0);

    const admittedLog = await waitForLogEntry(app.url, (entry) => entry.status === 200);
    expect(admittedLog.result_category).toBe("success");
    const admittedOutcomes = admittedLog.decision_trace?.events.map((event) => event.outcome) ?? [];
    expect(admittedOutcomes).toContain("admission_waiting");
    expect(admittedOutcomes).toContain("admission_admitted");
    const rejectedLog = await waitForLogEntry(app.url, (entry) => entry.status === 429);
    expect(rejectedLog.result_category).toBe("rate_limit");
    const rejectedOutcomes = rejectedLog.decision_trace?.events.map((event) => event.outcome) ?? [];
    expect(rejectedOutcomes).toContain("admission_waiting");
    expect(rejectedOutcomes).toContain("admission_rejected");
  });

  it("applies runtime no-profile OpenAI pool admission without a profile", async () => {
    const { upstream, state, releaseNext } = await startGatedUpstream();
    const app = await startApp(`${upstream.url}/v1`, undefined, {
      primary: {
        api_key: "",
        api_key_env: "",
        api_keys: [{
          id: "k1",
          label: "alpha",
          api_key: "synthetic-1",
          enabled: true,
          admission: { max_in_flight: 1, max_pending: 1, max_wait_ms: 120 }
        }]
      }
    });
    const first = postResponses(app.url, "gpt-hold", true);
    await waitFor(() => state.requests.length === 1);
    const timedOut = await postResponses(app.url, "gpt-runtime-timeout");
    expect(timedOut.status).toBe(429);
    const timedOutBody = await timedOut.json() as { error: { code: string; message: string } };
    expect(timedOutBody.error.code).toBe("admission_timeout");
    expect(timedOutBody.error.message).toContain('key "alpha"');
    expect(state.requests).toHaveLength(1);
    releaseNext();
    expect((await first).status).toBe(200);
    expect(state.maxActive).toBe(1);
  });

  it("rejects a waiter when max_wait_ms expires and removes aborted waiters without upstream attempts", async () => {
    const { upstream, state, releaseNext } = await startGatedUpstream();
    const app = await startApp(`${upstream.url}/v1`, undefined, {
      primary: { api_key: "synthetic-key", api_key_env: "" }
    });
    await applyCodexAdmissionProfile(app.url, upstream.url, { max_in_flight: 1, max_pending: 2, max_wait_ms: 120 });

    const first = postResponses(app.url, "gpt-hold", true);
    await waitFor(() => state.requests.length === 1);
    const timedOut = await postResponses(app.url, "gpt-timeout");
    expect(timedOut.status).toBe(429);
    expect(timedOut.headers.get("retry-after")).toBe("1");
    const timedOutBody = await timedOut.json() as { error: { code: string; message: string } };
    expect(timedOutBody.error.code).toBe("admission_timeout");
    expect(timedOutBody.error.message).toContain('key "alpha"');
    expect(state.requests).toHaveLength(1);
    releaseNext();
    expect((await first).status).toBe(200);

    // A longer wait window lets the client cancel while still queued.
    const updated = await fetchJson<PublicConfig>(`${app.url}/api/config/profiles`, "PATCH", {
      scope: "codex",
      profile_id: (await fetchJson<PublicConfig>(`${app.url}/api/config/profiles`, "GET")).body.profiles[0].id,
      config: { primary: { api_keys: [{ id: "k1", admission: { max_in_flight: 1, max_pending: 2, max_wait_ms: 5_000 } }] } }
    });
    expect(updated.response.status).toBe(200);

    const held = postResponses(app.url, "gpt-held-again", true);
    await waitFor(() => state.requests.length === 2);
    const controller = new AbortController();
    const aborted = fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ model: "gpt-aborted", input: "hi" }),
      signal: controller.signal
    });
    await waitFor(async () => {
      const { body } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
      return body.primary_failover.candidates.some((candidate) => candidate.queued === 1);
    });
    controller.abort();
    await expect(aborted).rejects.toThrow();
    await waitFor(async () => {
      const { body } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
      return body.primary_failover.candidates.every((candidate) => (candidate.queued ?? 0) === 0);
    });
    releaseNext();
    expect((await held).status).toBe(200);
    expect(state.requests.map((request) => request.model)).toEqual(["gpt-hold", "gpt-held-again"]);
    expect(state.maxActive).toBe(1);
  });

  it("applies Claude pool admission with health queued counts and local 429 rejection", async () => {
    const { upstream, state, releaseNext } = await startGatedUpstream();
    const app = await startApp(undefined, undefined, {
      claude: {
        primary: {
          base_url: upstream.url,
          api_key: "",
          api_key_env: "",
          api_keys: [{
            id: "c1",
            label: "claude-alpha",
            api_key: "synthetic-1",
            enabled: true,
            admission: { max_in_flight: 1, max_pending: 1, max_wait_ms: 2_000 }
          }]
        }
      }
    });

    const first = postClaude(app.url, "claude-hold", true);
    await waitFor(() => state.requests.length === 1);
    const second = postClaude(app.url, "claude-second");
    await waitFor(async () => {
      const { body } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
      return body.claude_scheduling.profiles[0].keys.some((key) =>
        key.queued === 1 &&
        key.admission?.max_in_flight === 1 &&
        key.admission.max_pending === 1 &&
        key.admission.max_wait_ms === 2_000);
    });

    const third = await postClaude(app.url, "claude-third");
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBe("1");
    const thirdBody = await third.json() as { error: { type: string; code: string; message: string } };
    expect(thirdBody.error).toMatchObject({ type: "rate_limit_error", code: "admission_queue_full" });
    expect(thirdBody.error.message).toContain('key "claude-alpha"');
    expect(state.requests).toHaveLength(1);

    releaseNext();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(state.requests.map((request) => request.model)).toEqual(["claude-hold", "claude-second"]);
    expect(state.maxActive).toBe(1);
    const { body: health } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(health.claude_scheduling.profiles[0].keys[0]).toMatchObject({ in_flight: 0 });
    expect(health.claude_scheduling.profiles[0].keys[0].queued ?? 0).toBe(0);

    const claudeAdmittedLog = await waitForLogEntry(app.url, (entry) => entry.route === "claude" && entry.status === 200);
    expect(claudeAdmittedLog.result_category).toBe("success");
    const claudeAdmittedOutcomes = claudeAdmittedLog.decision_trace?.events.map((event) => event.outcome) ?? [];
    expect(claudeAdmittedOutcomes).toContain("admission_waiting");
    expect(claudeAdmittedOutcomes).toContain("admission_admitted");
    const claudeRejectedLog = await waitForLogEntry(app.url, (entry) => entry.route === "claude" && entry.status === 429);
    expect(claudeRejectedLog.result_category).toBe("rate_limit");
    const claudeRejectedOutcomes = claudeRejectedLog.decision_trace?.events.map((event) => event.outcome) ?? [];
    expect(claudeRejectedOutcomes).toContain("admission_waiting");
    expect(claudeRejectedOutcomes).toContain("admission_rejected");
  });
});
