import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureBody, fetchJson, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

it.each(["primary", "claude"].flatMap(ingress => ["priority", "spread"].flatMap(mode => [false, true].map(late => ({ ingress, mode, late })))))
  ("keeps first accepted binding when a previously unbound older request finishes: $ingress / $mode / late=$late", async ({ ingress, mode, late }) => {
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
      writeJsonResponse(res, ingress === "primary"
        ? { id: `resp_${action}`, object: "response", status: "completed", output: [] }
        : { id: `msg_${action}`, type: "message", role: "assistant", model: "synthetic", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    });
    const config = structuredClone(DEFAULT_CONFIG);
    const route = ingress === "primary" ? config.primary : config.claude.primary;
    const pool = ["first", "second"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true, priority: 0 }));
    Object.assign(route, { base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: mode === "spread" ? "spread" : "fill_first", api_keys: pool });
    config.primary_failover.auto_schedule = true;
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const profileScopes = ingress === "primary"
      ? { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary: route, compact: config.compact } }] } }
      : { claude: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { claude: config.claude } }] } };
    const app = await startApp(undefined, undefined, { ...config, profile_scopes: profileScopes });
    const send = (action: string) => ingress === "primary"
      ? postJson(app.url, "/v1/responses", { model: "synthetic", metadata: { action }, input: [
          { type: "compaction", encrypted_content: "synthetic-shared-state" }, { role: "user", content: action }
        ] })
      : postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", metadata: { action }, max_tokens: 10, messages: [{ role: "user", content: action }] }, { "x-claude-code-session-id": "shared-session" });
    const settled = async (response: Response) => {
      expect(response.status).toBe(200);
      await response.text();
      await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    };
    const slow = send("slow");
    try {
      await started;
      if (!late) { release(); await settled(await slow); }
      if (mode === "priority") {
        const api_keys = pool.map(key => ({ ...key, priority: key.id === "second" ? 1 : 0 }));
        const changed = await fetchJson(app.url + "/api/config", "PATCH", ingress === "primary"
          ? { primary: { api_keys } } : { claude: { primary: { api_keys } } });
        expect(changed.response.status).toBe(200);
      } else {
        // Both pools draw spread keys by weighted score: while the older request
        // holds one key, a roll inside the idle key's weight lands on it.
        random.mockReturnValue(ingress === "primary" ? 0 : 0.5);
      }
      await settled(await send("newer"));
      const expectedKey = late ? "Bearer synthetic-second" : "Bearer synthetic-first";
      expect(seen.at(-1)).toEqual({ action: "newer", key: expectedKey });
      release();
      if (late) await settled(await slow);
      await settled(await send("next"));
      expect(seen.at(-1)).toEqual({ action: "next", key: expectedKey });
    } finally { release(); await slow; }
  }
);
