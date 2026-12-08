import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { RequestLogger } from "../src/server/logger.js";
import { stateDomainForPrimary } from "../src/server/provider-state-domain.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each(["default", "explicit-change", "explicit-shared", "unchanged", "unhealthy", "legacy", "legacy-credential"] as const)(
  "requires evidence for old sessions after credential changes: %s", async mode => {
    const attempts: boolean[] = [];
    let rejectState = false;
    let sequence = 0;
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body);
      const encrypted = Array.isArray(body.input) && body.input.some((item: Record<string, unknown>) => Object.hasOwn(item, "encrypted_content"));
      attempts.push(encrypted);
      if (rejectState && encrypted) {
        return writeJsonResponse(res, { error: { message: "Synthetic gateway failed before generation." } }, 502);
      }
      writeJsonResponse(res, { id: `resp_fixture_${++sequence}`, status: "completed", output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "continued" }] }
      ] });
    });
    const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "synthetic-old-account", api_key_env: "",
      state_domain_id: mode === "explicit-shared" ? "synthetic-shared" : "" };
    const app = await startApp(upstream.url, upstream.url, { primary, primary_failover: { auto_schedule: false },
      profile_scopes: { codex: { active_profile_id: "profile", profiles: [{ id: "profile", name: "Synthetic", config: { primary, compact: DEFAULT_CONFIG.compact } }] } } });
    const stateful = { model: "synthetic", store: false, input: [
      { type: "reasoning", id: "rs_fixture", encrypted_content: "synthetic-account-bound-seal", summary: [] },
      { type: "message", role: "user", content: "Continue." }
    ] };
    const request = async (body: unknown, session: string) => {
      const result = await postJson(app.url, "/v1/responses", body, { "x-compactgate-session": session });
      await result.text();
      const log = await waitForLogEntry(app.url, row => row.request_id === result.headers.get("x-compactgate-request-id"));
      return { status: result.status, portability: log.provider_state_portability };
    };
    expect((await request(stateful, "existing-session")).status).toBe(200);
    await app.config.updateProfile("codex", "profile", undefined, { primary: {
      api_key: mode === "unchanged" ? "synthetic-old-account" : "synthetic-new-account",
      ...(mode === "explicit-change" ? { state_domain_id: "synthetic-new-domain" } : {})
    } });
    if (mode !== "unhealthy") {
      expect((await request({ model: "synthetic", input: "Warm the new account." }, "new-health-session")).status).toBe(200);
    }
    if (mode === "legacy" || mode === "legacy-credential") {
      vi.spyOn(RequestLogger.prototype, "findProviderStateBinding").mockReturnValue({ profileId: "profile",
        stateDomainId: mode === "legacy" ? `profile:profile:${new URL(upstream.url).origin}`
          : stateDomainForPrimary(primary, "profile"), generation: 0, expiresAt: Date.now() + 60_000 });
    }
    rejectState = true;
    attempts.length = 0;
    const outcomes = [await request(stateful, "existing-session"), await request(stateful, "existing-session")];
    const recovers = ["default", "explicit-change", "legacy", "legacy-credential"].includes(mode);
    expect(outcomes.map(outcome => outcome.status), JSON.stringify(outcomes)).toEqual(
      recovers ? mode.startsWith("legacy") ? [502, 200] : [200, 200] : [502, 502]);
    if (!recovers) expect(attempts).toEqual([true, true]);
  }
);

it("uses the resolved credential without exposing it or changing an OAuth/shared domain", () => {
  const primary = { ...DEFAULT_CONFIG.primary, api_key: "synthetic-account-a" };
  const before = stateDomainForPrimary(primary, "profile", "key");
  expect(before).not.toContain(primary.api_key);
  expect(stateDomainForPrimary({ ...primary, api_key: "synthetic-account-b" }, "profile", "key")).not.toBe(before);
  vi.stubEnv("COMPACTGATE_SYNTHETIC_DOMAIN_KEY", primary.api_key);
  expect(stateDomainForPrimary({ ...primary, api_key: "", api_key_env: "COMPACTGATE_SYNTHETIC_DOMAIN_KEY" }, "profile", "key")).toBe(before);
  vi.stubEnv("COMPACTGATE_SYNTHETIC_DOMAIN_KEY", "synthetic-account-b");
  expect(stateDomainForPrimary({ ...primary, api_key: "", api_key_env: "COMPACTGATE_SYNTHETIC_DOMAIN_KEY" }, "profile", "key")).not.toBe(before);
  expect(stateDomainForPrimary({ ...primary, oauth_account_id: "synthetic-oauth" }, "profile", "key"))
    .toBe(stateDomainForPrimary({ ...primary, api_key: "synthetic-account-b", oauth_account_id: "synthetic-oauth" }, "profile", "key"));
  expect(stateDomainForPrimary({ ...primary, state_domain_id: "shared" }, "profile", "key")).toBe("shared");
});
