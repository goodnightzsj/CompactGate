import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { upstreamResourceHeaderIdentity } from "../src/server/credentials.js";
import { isLegacyDefaultStateDomain, stateDomainForPrimary } from "../src/server/provider-state-domain.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["configured-key", "authorization", "openai-project", "api-key", "anthropic-api-key", "x-anthropic-api-key", "cookie", "custom-header", "base-path", "base-query", "request-query", "url-auth"])(
  "recovers a bound session after the effective account changes through %s", async mode => {
    const seen: Array<{ account: string; encrypted: boolean }> = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body);
      const account = mode === "base-path" ? req.url!.includes("tenant-b") ? "B" : "A"
        : mode.endsWith("query") ? new URL(req.url!, upstream.url).searchParams.get("api_key")!
        : mode === "url-auth" ? req.headers.authorization === `Basic ${Buffer.from("synthetic:B").toString("base64")}` ? "B" : "A"
        : mode === "configured-key" || mode === "authorization" ? req.headers.authorization === "Bearer synthetic-B" ? "B" : "A"
        : String(req.headers[mode === "custom-header" ? "x-synthetic-account" : mode]);
      const encrypted = Array.isArray(body.input) && body.input.some((item: Record<string, unknown>) => Object.hasOwn(item, "encrypted_content"));
      seen.push({ account, encrypted });
      if (account === "B" && encrypted) {
        writeJsonResponse(res, { error: { message: "Synthetic gateway failed before generation." } }, 502);
      } else {
        writeJsonResponse(res, { id: `resp_${seen.length}`, status: "completed", output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "Continued." }] }
        ] });
      }
    });
    const primary = { ...DEFAULT_CONFIG.primary, api_key: mode === "authorization" || mode === "url-auth" ? "" : "synthetic-A", api_key_env: "",
      base_url: mode === "base-path" ? `${upstream.url}/tenant-a` : mode.endsWith("query") ? `${upstream.url}?api_key=A`
        : mode === "url-auth" ? upstream.url.replace("http://", "http://synthetic:A@") : upstream.url,
      extra_headers: mode === "custom-header" ? { "x-synthetic-account": "A" } : {} };
    const app = await startApp(upstream.url, upstream.url, { primary, primary_failover: { auto_schedule: false },
      profile_scopes: { codex: { active_profile_id: "profile", profiles: [{ id: "profile", name: "Synthetic",
        config: { primary, compact: DEFAULT_CONFIG.compact } }] } } });
    const stateful = { model: "synthetic", store: false, input: [
      { type: "reasoning", id: "rs_synthetic", encrypted_content: "opaque-synthetic-account-bound-state", summary: [] },
      { type: "message", role: "user", content: "Continue." }
    ] };
    const send = async (body: unknown, session: string, account: string) => {
      const response = await postJson(app.url, `/v1/responses${mode === "request-query" ? `?api_key=${account}` : ""}`, body, { "x-compactgate-session": session,
        ...(mode === "authorization" ? { authorization: `Bearer synthetic-${account}` } :
          ["configured-key", "base-path", "custom-header", "base-query", "request-query", "url-auth"].includes(mode) ? {} : { [mode]: account }) });
      await response.text();
      const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
      return { status: response.status, portability: log.provider_state_portability };
    };
    expect((await send(stateful, "existing-session", "A")).status).toBe(200);
    if (mode === "configured-key") await app.config.updateProfile("codex", "profile", undefined, { primary: { api_key: "synthetic-B" } });
    if (mode === "base-path") await app.config.updateProfile("codex", "profile", undefined, { primary: { base_url: `${upstream.url}/tenant-b` } });
    if (mode === "base-query") await app.config.updateProfile("codex", "profile", undefined, { primary: { base_url: `${upstream.url}?api_key=B` } });
    if (mode === "url-auth") await app.config.updateProfile("codex", "profile", undefined, {
      primary: { base_url: upstream.url.replace("http://", "http://synthetic:B@") }
    });
    if (mode === "custom-header") await app.config.updateProfile("codex", "profile", undefined, { primary: { extra_headers: { "x-synthetic-account": "B" } } });
    expect((await send({ model: "synthetic", input: "Seed B health." }, "new-health-session", "B")).status).toBe(200);
    seen.length = 0;
    const first = await send(stateful, "existing-session", "B");
    expect(first.status).toBe(200);
    expect(first.portability).toMatchObject({ trigger: "profile_switch_failure", target_state_free_success: true });
    expect(first.portability?.source_state_domain_hash).not.toBe(first.portability?.target_state_domain_hash);
    expect((await send(stateful, "existing-session", "B")).status).toBe(200);
    expect(seen.every(item => item.account === "B")).toBe(true);
    expect(seen[0].encrypted).toBe(true);
    expect(seen.some(item => !item.encrypted)).toBe(true);
  });

it("uses only effective identity and keeps OAuth refresh and explicit domains stable", () => {
  const primary = { ...DEFAULT_CONFIG.primary, base_url: "https://synthetic.invalid/tenant-a", api_key: "unused-config-key" };
  const domain = (headers: Record<string, string>, route = primary) => stateDomainForPrimary(route, "profile", "key",
    { headers: upstreamResourceHeaderIdentity(headers, Object.keys(route.extra_headers), Boolean(route.oauth_account_id)), upstream: new URL(route.base_url) });
  const before = domain({ authorization: "Bearer synthetic-A", "openai-project": "project-a" });
  expect(before).not.toContain("synthetic-A");
  expect(before).not.toContain("project-a");
  expect(domain({ authorization: "Bearer synthetic-A", "openai-project": "project-a" }, { ...primary, api_key: "different-unused-key" })).toBe(before);
  expect(domain({ "OpenAI-Project": "project-a", Authorization: "Bearer synthetic-A", "user-agent": "changed" },
    { ...primary, base_url: `${primary.base_url}/` })).toBe(before);
  const oauth = { ...primary, oauth_account_id: "stable-account" };
  expect(stateDomainForPrimary(oauth, "first-profile", "key-a", { headers: [], upstream: new URL(oauth.base_url) }))
    .toBe(stateDomainForPrimary(oauth, "second-profile", "key-b", { headers: [], upstream: new URL(oauth.base_url) }));
  expect(stateDomainForPrimary(primary, "profile", null, { headers: [], upstream: new URL(`${primary.base_url}/responses`) }))
    .toBe(stateDomainForPrimary(primary, "profile", "__direct__", { headers: [], upstream: new URL(`${primary.base_url}/responses/compact`) }));
  expect(domain({ authorization: "Bearer old-token", "chatgpt-account-id": "account-a" }, oauth))
    .toBe(domain({ authorization: "Bearer refreshed-token", "chatgpt-account-id": "account-a" }, oauth));
  expect(domain({ authorization: "Bearer refreshed-token", "chatgpt-account-id": "account-b" }, oauth))
    .not.toBe(domain({ authorization: "Bearer old-token", "chatgpt-account-id": "account-a" }, oauth));
  expect(domain({ authorization: "Bearer synthetic-B" }, { ...primary, state_domain_id: "shared" })).toBe("shared");
  const urlAccount = { ...primary, base_url: "https://synthetic-user:A@synthetic.invalid/tenant-a" };
  const changedUrlAccount = { ...primary, base_url: "https://synthetic-user:B@synthetic.invalid/tenant-a" };
  expect(domain({}, urlAccount)).not.toBe(domain({}, changedUrlAccount));
  expect(domain({ authorization: "" }, urlAccount)).toBe(domain({}, urlAccount));
  expect(domain({ authorization: "" }, urlAccount)).not.toBe(domain({ authorization: "" }, changedUrlAccount));
  expect(domain({ authorization: `Basic ${Buffer.from("synthetic-user:A").toString("base64")}` })).toBe(domain({}, urlAccount));
  expect(domain({ authorization: "Bearer overrides-url" }, urlAccount))
    .toBe(domain({ authorization: "Bearer overrides-url" }, changedUrlAccount));
  expect(isLegacyDefaultStateDomain(before)).toBe(false);
  for (const legacy of ["https://synthetic.invalid", "profile:removed#key:https://synthetic.invalid:credential:sha256:abc",
    "oauth:old-account:https://synthetic.invalid"]) expect(isLegacyDefaultStateDomain(legacy)).toBe(true);
});

it.each([false, true])("preserves URL-shaped explicit source domains when a profile is selected directly (shared=%s)", async shared => {
  const seen: boolean[] = [];
  let reject = false;
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body);
    const encrypted = Array.isArray(body.input) && body.input.some((item: Record<string, unknown>) => "encrypted_content" in item);
    seen.push(encrypted);
    writeJsonResponse(res, reject && encrypted ? { error: { message: "Synthetic gateway failed before generation." } }
      : { id: `resp_${seen.length}`, status: "completed", output: [] }, reject && encrypted ? 502 : 200);
  });
  const app = await startApp(upstream.url, undefined, { primary_failover: { auto_schedule: false },
    profile_scopes: { codex: { active_profile_id: "a", profiles: ["a", "b"].map(id => ({ id, name: id, config: {
      primary: { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "synthetic", api_key_env: "",
        state_domain_id: `https://shared-${shared ? "a" : id}.synthetic.invalid` }, compact: DEFAULT_CONFIG.compact
    } })) } } });
  const stateful = { model: "synthetic", input: [
    { type: "reasoning", encrypted_content: "synthetic-account-state", summary: [] }, { role: "user", content: "Continue" }
  ] };
  const send = async (profile: string, session: string, body: unknown) => {
    const response = await postJson(app.url, "/v1/responses", body, { "x-compactgate-profile": profile, "x-compactgate-session": session });
    await response.text();
    const log = await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
    return { status: response.status, trigger: log.provider_state_portability?.trigger };
  };
  expect((await send("a", "old-session", stateful)).status).toBe(200);
  expect((await send("b", "health-session", { model: "synthetic", input: "Seed" })).status).toBe(200);
  reject = true;
  expect(await send("b", "old-session", stateful)).toEqual({ status: shared ? 502 : 200, trigger: shared ? "none" : "profile_switch_failure" });
});
