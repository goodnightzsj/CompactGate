import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLAUDE_HEADERS, postClaudeMessage, startCapturedClaudeUpstream } from "./server-claude-core-helpers.js";
import { fetchLogPage, seedLegacyLogDatabase, waitForLogEntry } from "./helpers/server-test-logs.js";
import { startApp, startAppInDir, startJsonUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("log Claude scene persistence and filter", () => {
  it("persists each Claude scene and filters logs by scene", async () => {
    const claudeUpstream = await startCapturedClaudeUpstream([], (_req, res) => {
      writeJsonResponse(res, {
        id: "msg_synthetic", type: "message", role: "assistant", model: "claude-synthetic",
        content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 2 }
      });
    });
    const openaiUpstream = await startJsonUpstream({ ok: true });
    const app = await startApp(openaiUpstream.url, openaiUpstream.url, {
      claude: {
        long_context_bytes: 100,
        primary: { base_url: claudeUpstream.url, api_key: "synthetic-key", api_key_env: "" }
      }
    });
    const sendClaude = (body: unknown, session: string) => postClaudeMessage(
      app.url, "/anthropic/v1/messages",
      { max_tokens: 16, messages: [{ role: "user", content: "hi" }], ...(body as object) },
      { ...CLAUDE_HEADERS, "x-claude-code-session-id": session }
    );
    const requests: Array<[string, unknown]> = [
      ["default", { model: "claude-sonnet-4-6" }],
      ["background", { model: "claude-haiku-4-5" }],
      ["web_search", { model: "claude-sonnet-4-6", tools: [{ type: "web_search_20250305", name: "web_search" }] }],
      ["long_context", { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "x".repeat(200) }] }]
    ];
    for (const [name, body] of requests) {
      const response = await sendClaude(body, `scene-${name}`);
      expect(response.status).toBe(200);
      await response.text();
    }
    const openai = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input: "non-claude request" })
    });
    expect(openai.status).toBe(200);
    await openai.text();
    const openaiLog = await waitForLogEntry(app.url, (entry) => entry.route === "primary");
    expect(openaiLog.claude_scene).toBeNull();

    const allClaude = await fetchLogPage(app.url, "?route=claude");
    expect(allClaude.total).toBe(4);
    expect(allClaude.logs.map((entry) => entry.claude_scene).sort()).toEqual([
      "background", "default", "long_context", "web_search"
    ]);

    const background = await fetchLogPage(app.url, "?scene=background");
    expect(background.total).toBe(1);
    expect(background.logs[0]).toMatchObject({
      route: "claude",
      source_model: "claude-haiku-4-5",
      claude_scene: "background"
    });
    expect(background.counts).toEqual({ all: 1, primary: 0, compact: 0, claude: 1 });
    expect(background.status_counts).toEqual({ all: 1, normal: 1, error: 0 });

    const webSearch = await fetchLogPage(app.url, "?scene=web_search&route=claude");
    expect(webSearch.total).toBe(1);
    expect(webSearch.logs[0]).toMatchObject({ claude_scene: "web_search" });
    const longContext = await fetchLogPage(app.url, "?scene=long_context");
    expect(longContext.total).toBe(1);
    expect(longContext.logs[0]).toMatchObject({ claude_scene: "long_context" });
    expect((await fetchLogPage(app.url, "?scene=image")).total).toBe(0);
    expect((await fetchLogPage(app.url, "?scene=default&route=primary")).total).toBe(0);

    const invalid = await fetch(`${app.url}/api/logs/recent?scene=bogus`);
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toBe(
      "Log scene must be default, long_context, background, web_search, thinking or image."
    );
    const empty = await fetch(`${app.url}/api/logs/recent?scene=`);
    expect(empty.status).toBe(400);
  });

  it("migrates legacy log databases with null scenes that never match a scene filter", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-scene-migrate-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    seedLegacyLogDatabase(path.join(dir, "compactgate-logs.sqlite"));
    const app = await startAppInDir(dir);
    const all = await fetchLogPage(app.url);
    expect(all.logs[0]).toMatchObject({ request_id: "legacy-request", claude_scene: null });
    const filtered = await fetchLogPage(app.url, "?scene=default");
    expect(filtered.total).toBe(0);
    expect(filtered.logs).toEqual([]);
  });
});
