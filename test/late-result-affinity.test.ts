import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureBody, fetchJson, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

it.each([false, true])("keeps accepted compaction on its account after priority change, concurrent success=%s", async overlap => {
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { arrived = resolve; });
  const seen: Array<{ action: string; key: string }> = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse(await captureBody(req));
    const action = body.metadata.action as string;
    seen.push({ action, key: String(req.headers.authorization) });
    if (action === "slow") { arrived(); await gate; }
    writeJsonResponse(res, { id: `resp_${action}`, object: "response", status: "completed", output: [] });
  });
  const pool = ["first", "second"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true, priority: 0 }));
  const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "fill_first", api_keys: pool };
  vi.spyOn(Math, "random").mockReturnValue(0);
  const app = await startApp(upstream.url, undefined, { primary, primary_failover: { auto_schedule: true },
    profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary, compact: DEFAULT_CONFIG.compact } }] } } });
  const send = (action: string, state = false) => postJson(app.url, "/v1/responses", {
    model: "synthetic", metadata: { action },
    input: state ? [{ type: "compaction", encrypted_content: "synthetic-provider-state" }, { role: "user", content: action }] : action
  });
  const settled = async (response: Response) => {
    expect(response.status).toBe(200);
    await response.text();
    await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
  };
  const slow = send("slow", true);
  try {
    await started;
    if (overlap) await settled(await send("fast"));
    release();
    await settled(await slow);
    const changed = await fetchJson(app.url + "/api/config", "PATCH", { primary: { api_keys: pool.map(key => ({ ...key, priority: key.id === "second" ? 1 : 0 })) } });
    expect(changed.response.status).toBe(200);
    await settled(await send("next", true));
    expect(seen.at(-1)).toEqual({ action: "next", key: "Bearer synthetic-first" });
  } finally { release(); await slow; }
});

it.each([
  { ingress: "primary", lateOld: true, failure: true },
  { ingress: "primary", lateOld: false, failure: true },
  { ingress: "primary", lateOld: true, failure: false },
  { ingress: "claude", lateOld: true, failure: true }
] as const)("keeps $ingress affinity with lateOld=$lateOld and failure=$failure", async ({ ingress, lateOld, failure }) => {
  let releaseOld!: () => void;
  let oldArrived!: () => void;
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
  const oldStarted = new Promise<void>(resolve => { oldArrived = resolve; });
  const seen: Array<{ action: string; key: string }> = [];
  const upstream = await startUpstream(async (req, res) => {
    const rawBody = await captureBody(req);
    const body = rawBody ? JSON.parse(rawBody) : {};
    const action = req.method === "GET" ? "resource" : ingress === "primary" ? body.input : body.messages[0].content;
    const key = String(req.headers.authorization);
    seen.push({ action, key });
    if (action === "old") { oldArrived(); await oldGate; }
    if (action === "limit") {
      res.setHeader("retry-after", "0.2");
      writeJsonResponse(res, { error: { message: "Synthetic temporary rate limit" } }, 429);
      return;
    }
    writeJsonResponse(res, ingress === "primary"
      ? { id: `resp_${action}`, object: "response", status: "completed", model: "synthetic", output: [] }
      : { id: `msg_${action}`, type: "message", role: "assistant", model: "synthetic", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const config = structuredClone(DEFAULT_CONFIG);
  const primary = ingress === "primary" ? config.primary : config.claude.primary;
  Object.assign(primary, { base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "fill_first",
    api_keys: ["first", "second"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) });
  config.primary_failover.auto_schedule = true;
  const profileScopes = ingress === "primary"
    ? { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary, compact: config.compact } }] } }
    : { claude: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { claude: config.claude } }] } };
  vi.spyOn(Math, "random").mockReturnValue(0);
  const app = await startApp(undefined, undefined, { ...config, profile_scopes: profileScopes });
  const send = (action: string, session = "same") => ingress === "primary"
    ? postJson(app.url, "/v1/responses", { model: "synthetic", input: action, prompt_cache_key: session })
    : postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 10, messages: [{ role: "user", content: action }] }, { "x-claude-code-session-id": session });
  const settled = async (response: Response) => {
    await response.text();
    await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
  };
  const old = send("old");
  try {
    await oldStarted;
    if (failure) {
      const limited = await send("limit", "unrelated");
      expect(limited.status).toBe(429);
      await settled(limited);
    }
    if (!lateOld) { releaseOld(); await settled(await old); }
    const newer = await send("newer");
    expect(newer.status).toBe(200);
    await settled(newer);
    const expectedKey = failure ? "Bearer synthetic-second" : "Bearer synthetic-first";
    expect(seen.at(-1)).toEqual({ action: "newer", key: expectedKey });
    releaseOld();
    if (lateOld) await settled(await old);
    await new Promise(resolve => setTimeout(resolve, 250));
    if (ingress === "primary") {
      await settled(await fetch(`${app.url}/v1/responses/resp_old`));
      expect(seen.at(-1)).toEqual({ action: "resource", key: "Bearer synthetic-first" });
    }
    await settled(await send("next"));
    expect(seen.at(-1)).toEqual({ action: "next", key: expectedKey });
  } finally { releaseOld(); await old; }
});
