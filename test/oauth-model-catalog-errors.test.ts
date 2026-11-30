import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { afterEach, expect, it, vi } from "vitest";
import { OAUTH_PROVIDERS } from "../src/shared/oauth.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import { startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

const cases = OAUTH_PROVIDERS.filter(provider => provider.id !== "google-vertex")
  .flatMap(provider => [undefined, null, { type: "authentication_error", message: "synthetic-private-provider-error" }, "", false].map(error => ({ provider: provider.id, error })));

it.each(["complete", "404", "repeated", "missing", "invalid page", "other provider", "disconnect"])(
  "only paginates the bound Kimi catalog without hiding later failures: %s", async mode => {
    const paths: string[] = [];
    let beforeReply: (() => Promise<void>) | undefined;
    const upstream = await startUpstream(async (req, res) => {
      paths.push(req.url!);
      await beforeReply?.();
      const after = new URL(req.url!, "http://fixture.invalid").searchParams.has("after_id");
      if (after && mode === "404") return writeJsonResponse(res, {}, 404);
      if (after && mode === "invalid page") return writeJsonResponse(res, ["not an OAuth envelope"]);
      writeJsonResponse(res, after && mode !== "repeated"
        ? { data: [{ id: "a" }, { id: "z" }], has_more: false }
        : { data: [{ id: "z" }], has_more: true, last_id: mode === "missing" ? "" : "+ /" });
    });
    vi.spyOn(https, "request").mockImplementation(((url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) =>
      http.request(new URL(url.pathname + url.search, upstream.url), { ...options, agent: undefined }, callback)) as typeof https.request);
    const provider = mode === "other provider" ? "openrouter" : "kimi-code";
    const issuer = oauthTestProvider(provider);
    const app = await startApp(undefined, undefined, {}, issuer);
    const id = await issuer.authorize(app.config.oauth);
    for (const scope of ["codex", "claude"] as const) {
      await app.config.saveOAuthProfile(scope, id, "fixture", "z", app.config.revision);
      await app.config.applyProfile(scope, app.config.toPublicConfig().profile_scopes[scope].profiles[0].id);
    }
    const endpoints = [`/api/oauth/accounts/${id}/models`, "/api/openai/models", "/api/claude/models"];
    if (mode === "disconnect") beforeReply = () => app.config.oauth.disconnect(id);
    for (const endpoint of mode === "disconnect" ? endpoints.slice(0, 1) : endpoints) {
      paths.length = 0;
      const result = await (await fetch(app.url + endpoint)).json();
      const base = provider === "kimi-code" ? "/coding/v1/models" : "/api/v1/models";
      expect(paths).toEqual(["missing", "disconnect", "other provider"].includes(mode) ? [base] : [base, base + "?after_id=%2B+%2F"]);
      expect(result).toMatchObject(mode === "complete" ? { models: ["a", "z"], error: null }
        : mode === "other provider" ? { models: ["z"], error: null } : { models: [], error: expect.any(String) });
    }
  }
);

it.each(cases)("keeps OAuth catalog error evidence for $provider, error=$error", async ({ provider, error }) => {
  const rejected = error != null;
  let requests = 0;
  const catalog = provider === "openai-codex"
    ? { models: [{ slug: "synthetic-model", visibility: "list" }, { slug: "hidden", visibility: "hide" }] }
    : { data: [{ id: "synthetic-model", policy: { state: "enabled" }, supported_endpoints: ["/chat/completions"] },
      ...(provider === "github-copilot" ? [{ id: "disabled", policy: { state: "disabled" } },
        { id: "responses-only", supported_endpoints: ["/responses"] }] : [])] };
  const upstream = await startUpstream((_req, res) => {
    requests++;
    writeJsonResponse(res, { ...catalog, ...(error === undefined ? {} : { error }) });
  });
  vi.spyOn(https, "request").mockImplementation(((target: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) =>
    http.request(new URL(target.pathname + target.search, upstream.url), {
      ...options, agent: undefined, headers: { ...options.headers, host: target.host }
    }, callback)) as typeof https.request);
  const issuer = oauthTestProvider(provider);
  const app = await startApp(undefined, undefined, {}, issuer);
  const account = await issuer.authorize(app.config.oauth);
  for (const scope of ["codex", "claude"] as const) {
    await app.config.saveOAuthProfile(scope, account, `Synthetic ${scope}`, "synthetic-model", app.config.revision);
    await app.config.applyProfile(scope, app.config.toPublicConfig().profile_scopes[scope].profiles[0].id);
  }
  for (const endpoint of [`/api/oauth/accounts/${account}/models`, "/api/openai/models", "/api/claude/models"]) {
    const response = await fetch(app.url + endpoint);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(JSON.stringify(result)).not.toContain("synthetic-private-provider-error");
    expect.soft(result, endpoint).toMatchObject(rejected
      ? { models: [], error: expect.any(String) }
      : { models: ["synthetic-model"], error: null });
  }
  expect(requests).toBe(3);
});
