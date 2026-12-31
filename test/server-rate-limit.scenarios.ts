import { describe, expect, it } from "vitest";
import type { HealthResponse, PublicConfig, RoutePreviewResponse } from "../src/shared/types.js";
import { fetchJson, startApp, startClaudeUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const JSON_HEADERS = { "content-type": "application/json" };

async function startCountingUpstream() {
  const state = { requests: [] as string[] };
  const upstream = await startClaudeUpstream((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(body) as Record<string, unknown>; } catch { /* synthetic */ }
      const model = typeof parsed.model === "string" ? parsed.model : null;
      const path = req.url ?? "";
      state.requests.push(model ?? path);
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
    });
  });
  return { upstream, state };
}

function postResponses(url: string, model: string) {
  return fetch(`${url}/v1/responses`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ model, input: "hi" })
  });
}

function postClaude(url: string, model: string) {
  return fetch(`${url}/anthropic/v1/messages`, {
    method: "POST",
    headers: { ...JSON_HEADERS, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }]
    })
  });
}

describe("local per-key rate limits", () => {
  it("rejects over-limit Codex profile requests locally with Retry-After, trace and recovery", async () => {
    const { upstream, state } = await startCountingUpstream();
    const app = await startApp(`${upstream.url}/v1`, undefined, {
      primary: { api_key: "synthetic-key", api_key_env: "" }
    });
    const saved = await fetchJson<PublicConfig>(`${app.url}/api/config/profiles`, "POST", {
      scope: "codex",
      name: "Rate limit profile",
      config: {
        primary: {
          base_url: `${upstream.url}/v1`,
          api_key: "",
          api_key_env: "",
          api_keys: [{
            id: "k1",
            label: "alpha",
            api_key: "synthetic-1",
            enabled: true,
            rate_limit: { max_requests: 1, window_ms: 1_000 }
          }]
        },
        compact: { base_url: `${upstream.url}/v1`, api_key: "synthetic-key", api_key_env: "" }
      }
    });
    expect(saved.response.status).toBe(200);
    const profile = saved.body.profiles.find((candidate) => candidate.name === "Rate limit profile");
    expect(profile).toBeTruthy();
    const applied = await fetchJson<PublicConfig>(`${app.url}/api/config/profiles/apply`, "POST", {
      scope: "codex",
      profile_id: profile!.id
    });
    expect(applied.response.status).toBe(200);

    const first = await postResponses(app.url, "gpt-first");
    expect(first.status).toBe(200);
    expect(state.requests).toHaveLength(1);

    const second = await postResponses(app.url, "gpt-second");
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("1");
    const secondBody = await second.json() as { error: { type: string; code: string; message: string } };
    expect(secondBody.error).toMatchObject({ type: "rate_limit_error", code: "rate_limit_exceeded" });
    expect(secondBody.error.message).toContain('Key "alpha" exceeded local rate limit');
    expect(secondBody.error.message).toContain("1 requests per 1000ms");
    expect(state.requests).toHaveLength(1);

    const { body: health } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(health.primary_failover.candidates[0]).toMatchObject({
      in_flight: 0,
      successes: 1,
      failures: 0,
      rate_limit: { max_requests: 1, window_ms: 1_000 }
    });

    const rejectedLog = await waitForLogEntry(app.url, (entry) => entry.status === 429);
    expect(rejectedLog.result_category).toBe("rate_limit");
    const rejectedEvents = rejectedLog.decision_trace?.events ?? [];
    const rateLimitEvent = rejectedEvents.find((event) => event.outcome === "rate_limit_rejected");
    expect(rateLimitEvent).toMatchObject({
      stage: "credential",
      detail: expect.objectContaining({ key_id: "k1", key_label: "alpha", max_requests: 1, window_ms: 1_000 })
    });

    await new Promise((resolve) => setTimeout(resolve, 1_050));
    const third = await postResponses(app.url, "gpt-third");
    expect(third.status).toBe(200);
    expect(state.requests).toHaveLength(2);
  });

  it("applies runtime no-profile OpenAI rate limits without touching upstream", async () => {
    const { upstream, state } = await startCountingUpstream();
    const app = await startApp(`${upstream.url}/v1`, undefined, {
      primary: {
        api_key: "",
        api_key_env: "",
        api_keys: [{
          id: "k1",
          label: "alpha",
          api_key: "synthetic-1",
          enabled: true,
          rate_limit: { max_requests: 1, window_ms: 60_000 }
        }]
      }
    });
    const first = await postResponses(app.url, "gpt-first");
    expect(first.status).toBe(200);
    const second = await postResponses(app.url, "gpt-second");
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("60");
    const secondBody = await second.json() as { error: { type: string; code: string; message: string } };
    expect(secondBody.error).toMatchObject({ type: "rate_limit_error", code: "rate_limit_exceeded" });
    expect(state.requests).toHaveLength(1);
    const rejectedLog = await waitForLogEntry(app.url, (entry) => entry.status === 429);
    expect(rejectedLog.result_category).toBe("rate_limit");
    expect(rejectedLog.decision_trace?.events.map((event) => event.outcome)).toContain("rate_limit_rejected");
  });

  it("applies Claude pool rate limits with health snapshot and trace evidence", async () => {
    const { upstream, state } = await startCountingUpstream();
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
            rate_limit: { max_requests: 1, window_ms: 60_000 }
          }]
        }
      }
    });
    const first = await postClaude(app.url, "claude-first");
    expect(first.status).toBe(200);
    const second = await postClaude(app.url, "claude-second");
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("60");
    const secondBody = await second.json() as { error: { type: string; code: string; message: string } };
    expect(secondBody.error).toMatchObject({ type: "rate_limit_error", code: "rate_limit_exceeded" });
    expect(secondBody.error.message).toContain('Key "claude-alpha" exceeded local rate limit');
    expect(state.requests).toHaveLength(1);

    const { body: health } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(health.claude_scheduling.profiles[0].keys[0]).toMatchObject({
      in_flight: 0,
      successes: 1,
      failures: 0,
      rate_limit: { max_requests: 1, window_ms: 60_000 }
    });

    const rejectedLog = await waitForLogEntry(app.url, (entry) => entry.route === "claude" && entry.status === 429);
    expect(rejectedLog.result_category).toBe("rate_limit");
    const rateLimitEvent = rejectedLog.decision_trace?.events.find((event) => event.outcome === "rate_limit_rejected");
    expect(rateLimitEvent).toMatchObject({
      stage: "credential",
      detail: expect.objectContaining({ key_id: "c1", key_label: "claude-alpha" })
    });
  });

  it("fails over across free Codex pool keys before rejecting once every key is limited", async () => {
    const { upstream, state } = await startCountingUpstream();
    const app = await startApp(`${upstream.url}/v1`, undefined, {
      primary: { api_key: "synthetic-key", api_key_env: "" }
    });
    const saved = await fetchJson<PublicConfig>(`${app.url}/api/config/profiles`, "POST", {
      scope: "codex",
      name: "Rate limit pool",
      config: {
        primary: {
          base_url: `${upstream.url}/v1`,
          api_key: "",
          api_key_env: "",
          api_keys: [
            { id: "k1", label: "alpha", api_key: "synthetic-1", enabled: true, rate_limit: { max_requests: 1, window_ms: 60_000 } },
            { id: "k2", label: "beta", api_key: "synthetic-2", enabled: true, rate_limit: { max_requests: 1, window_ms: 60_000 } }
          ]
        },
        compact: { base_url: `${upstream.url}/v1`, api_key: "synthetic-key", api_key_env: "" }
      }
    });
    expect(saved.response.status).toBe(200);
    const profile = saved.body.profiles.find((candidate) => candidate.name === "Rate limit pool");
    expect(profile).toBeTruthy();
    const applied = await fetchJson<PublicConfig>(`${app.url}/api/config/profiles/apply`, "POST", {
      scope: "codex",
      profile_id: profile!.id
    });
    expect(applied.response.status).toBe(200);

    expect((await postResponses(app.url, "gpt-first")).status).toBe(200);
    const previewAfterFirst = await fetchJson<RoutePreviewResponse>(
      `${app.url}/api/test-route`, "POST", { path: "/v1/responses", body: { model: "gpt-preview", input: "hi" } }
    );
    expect(previewAfterFirst.body).toMatchObject({
      key_id: "k2",
      key_label: "beta",
      skipped: [{ key_id: "k1", key_label: "alpha", reason: "local_rate_limited" }]
    });
    expect((await postResponses(app.url, "gpt-second")).status).toBe(200);
    const third = await postResponses(app.url, "gpt-third");
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBe("60");
    expect(state.requests).toHaveLength(2);

    const { body: health } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(health.primary_failover.candidates.map((candidate) => ({
      key: candidate.key_id,
      in_flight: candidate.in_flight,
      successes: candidate.successes,
      failures: candidate.failures,
      used: candidate.rate_limit_usage?.used,
      remaining: candidate.rate_limit_usage?.remaining,
      hasReset: typeof candidate.rate_limit_usage?.reset_at === "string"
    }))).toEqual([
      { key: "k1", in_flight: 0, successes: 1, failures: 0, used: 1, remaining: 0, hasReset: true },
      { key: "k2", in_flight: 0, successes: 1, failures: 0, used: 1, remaining: 0, hasReset: true }
    ]);

    const logs = await fetchJson<{ logs: Array<{ status: number; decision_trace?: { events: Array<{ outcome: string; detail?: Record<string, unknown> }> } }> }>(
      `${app.url}/api/logs/recent?limit=10`, "GET"
    );
    const successEvents = logs.body.logs
      .filter((entry) => entry.status === 200)
      .flatMap((entry) => entry.decision_trace?.events ?? [])
      .filter((event) => event.outcome === "profile_selected");
    expect(successEvents.map((event) => event.detail?.key_id).sort()).toEqual(["k1", "k2"]);
    expect(successEvents.some((event) =>
      typeof event.detail?.skipped === "string" && event.detail.skipped.includes("alpha:local_rate_limited")
    )).toBe(true);
    const rejectedLog = await waitForLogEntry(app.url, (entry) => entry.status === 429);
    expect(rejectedLog.result_category).toBe("rate_limit");
    expect(rejectedLog.decision_trace?.events.map((event) => event.outcome)).toContain("rate_limit_rejected");
  });

  it("fails over across free Claude pool keys before rejecting once every key is limited", async () => {
    const { upstream, state } = await startCountingUpstream();
    const app = await startApp(undefined, undefined, {
      claude: {
        primary: {
          base_url: upstream.url,
          api_key: "",
          api_key_env: "",
          api_keys: [
            { id: "c1", label: "claude-alpha", api_key: "synthetic-1", enabled: true, rate_limit: { max_requests: 1, window_ms: 60_000 } },
            { id: "c2", label: "claude-beta", api_key: "synthetic-2", enabled: true, rate_limit: { max_requests: 1, window_ms: 60_000 } }
          ]
        }
      }
    });
    expect((await postClaude(app.url, "claude-first")).status).toBe(200);
    const previewAfterFirst = await fetchJson<RoutePreviewResponse>(
      `${app.url}/api/test-route`, "POST", {
        path: "/anthropic/v1/messages",
        body: { model: "claude-preview", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }
      }
    );
    expect(previewAfterFirst.body).toMatchObject({
      key_id: "c2",
      key_label: "claude-beta",
      skipped: [{ key_id: "c1", key_label: "claude-alpha", reason: "local_rate_limited" }]
    });
    expect((await postClaude(app.url, "claude-second")).status).toBe(200);
    const third = await postClaude(app.url, "claude-third");
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBe("60");
    expect(state.requests).toHaveLength(2);

    const { body: health } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    expect(health.claude_scheduling.profiles[0].keys.map((key) => ({
      key: key.key_id,
      in_flight: key.in_flight,
      successes: key.successes,
      failures: key.failures,
      used: key.rate_limit_usage?.used,
      remaining: key.rate_limit_usage?.remaining
    }))).toEqual([
      { key: "c1", in_flight: 0, successes: 1, failures: 0, used: 1, remaining: 0 },
      { key: "c2", in_flight: 0, successes: 1, failures: 0, used: 1, remaining: 0 }
    ]);

    const logs = await fetchJson<{ logs: Array<{ status: number; decision_trace?: { events: Array<{ outcome: string; detail?: Record<string, unknown> }> } }> }>(
      `${app.url}/api/logs/recent?limit=10`, "GET"
    );
    const successEvents = logs.body.logs
      .filter((entry) => entry.status === 200)
      .flatMap((entry) => entry.decision_trace?.events ?? [])
      .filter((event) => event.outcome === "key_selected");
    expect(successEvents.map((event) => event.detail?.key_id).sort()).toEqual(["c1", "c2"]);
    expect(successEvents.some((event) =>
      typeof event.detail?.skipped === "string" && event.detail.skipped.includes("claude-alpha:local_rate_limited")
    )).toBe(true);
    const rejectedLog = await waitForLogEntry(app.url, (entry) => entry.route === "claude" && entry.status === 429);
    expect(rejectedLog.result_category).toBe("rate_limit");
  });
});
