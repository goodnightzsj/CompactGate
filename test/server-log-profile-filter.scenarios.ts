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

describe("log profile persistence and filter", () => {
  it("persists selected and explicit profiles and filters logs by profile id", async () => {
    const claudeUpstream = await startCapturedClaudeUpstream([], (_req, res) => {
      writeJsonResponse(res, {
        id: "msg_synthetic", type: "message", role: "assistant", model: "claude-synthetic",
        content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 2 }
      });
    });
    const openaiUpstream = await startJsonUpstream({
      id: "resp_synthetic", status: "completed", output: [], output_text: "ok",
      usage: { input_tokens: 1, output_tokens: 1 }
    });
    const app = await startApp(openaiUpstream.url, openaiUpstream.url, {
      claude: { primary: { base_url: claudeUpstream.url, api_key: "synthetic-key", api_key_env: "" } }
    });
    await app.config.saveProfile("codex", "Codex Profile", {});
    await app.config.saveProfile("codex", "Codex Explicit", {});
    await app.config.saveProfile("claude", "Claude Profile", {});
    const config = app.config.toPublicConfig();
    const codexProfiles = config.profile_scopes.codex.profiles;
    const codexProfile = codexProfiles.find((profile) => profile.name === "Codex Profile")!;
    const explicitProfile = codexProfiles.find((profile) => profile.name === "Codex Explicit")!;
    const claudeProfile = config.profile_scopes.claude.profiles.find((profile) => profile.name === "Claude Profile")!;
    await app.config.applyProfile("codex", codexProfile.id);
    await app.config.applyProfile("claude", claudeProfile.id);

    const openai = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input: "profile default" })
    });
    expect(openai.status).toBe(200);
    await openai.text();
    const explicit = await fetch(`${app.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-compactgate-profile": explicitProfile.id },
      body: JSON.stringify({ model: "gpt-5.5", input: "profile explicit" })
    });
    expect(explicit.status).toBe(200);
    await explicit.text();
    const claude = await postClaudeMessage(app.url, "/anthropic/v1/messages", {
      model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }]
    }, CLAUDE_HEADERS);
    expect(claude.status).toBe(200);
    await claude.text();

    const defaultLog = await waitForLogEntry(app.url, (entry) =>
      entry.route === "primary" && entry.profile_id === codexProfile.id);
    expect(defaultLog).toMatchObject({
      profile_id: codexProfile.id,
      profile_name: "Codex Profile"
    });
    const explicitLog = await waitForLogEntry(app.url, (entry) =>
      entry.route === "primary" && entry.profile_id === explicitProfile.id);
    expect(explicitLog).toMatchObject({
      profile_id: explicitProfile.id,
      profile_name: "Codex Explicit"
    });
    const claudeLog = await waitForLogEntry(app.url, (entry) => entry.route === "claude");
    expect(claudeLog).toMatchObject({
      route: "claude",
      profile_id: claudeProfile.id,
      profile_name: "Claude Profile",
      claude_scene: "default"
    });

    const filteredCodex = await fetchLogPage(app.url, `?profile_id=${codexProfile.id}`);
    expect(filteredCodex.total).toBe(1);
    expect(filteredCodex.logs[0]?.request_id).toBe(defaultLog.request_id);
    expect(filteredCodex.counts).toEqual({ all: 1, primary: 1, compact: 0, claude: 0 });

    const filteredExplicit = await fetchLogPage(app.url, `?profile_id=${explicitProfile.id}`);
    expect(filteredExplicit.total).toBe(1);
    expect(filteredExplicit.logs[0]?.request_id).toBe(explicitLog.request_id);

    const filteredClaude = await fetchLogPage(app.url, `?profile_id=${claudeProfile.id}`);
    expect(filteredClaude.total).toBe(1);
    expect(filteredClaude.logs[0]).toMatchObject({ request_id: claudeLog.request_id, route: "claude" });
    expect((await fetchLogPage(app.url, `?profile_id=${claudeProfile.id}&route=primary`)).total).toBe(0);
    expect((await fetchLogPage(app.url, "?profile_id=missing-profile")).total).toBe(0);
    expect((await fetchLogPage(app.url, "?profile_id=")).total).toBe(0);

    const tooLong = await fetch(`${app.url}/api/logs/recent?profile_id=${"x".repeat(8193)}`);
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).error).toBe("Log profile filter is too long.");
  });

  it("migrates legacy log databases with null profiles matched only by the unrecorded filter", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "compactgate-profile-migrate-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    seedLegacyLogDatabase(path.join(dir, "compactgate-logs.sqlite"));
    const app = await startAppInDir(dir);
    const all = await fetchLogPage(app.url);
    expect(all.logs[0]).toMatchObject({
      request_id: "legacy-request",
      profile_id: null,
      profile_name: null
    });
    const unrecorded = await fetchLogPage(app.url, "?profile_id=");
    expect(unrecorded.total).toBe(1);
    expect(unrecorded.logs[0]?.request_id).toBe("legacy-request");
    expect((await fetchLogPage(app.url, "?profile_id=default")).total).toBe(0);
  });
});
