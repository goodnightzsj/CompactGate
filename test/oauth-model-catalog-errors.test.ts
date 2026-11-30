import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { afterEach, expect, it, vi } from "vitest";
import { OAUTH_PROVIDERS } from "../src/shared/oauth.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import { startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

const cases = OAUTH_PROVIDERS.filter(provider => provider.id !== "google-vertex")
  .flatMap(provider => [undefined, null, { type: "authentication_error", message: "synthetic-private-provider-error" }, "", false].map(error => ({ provider: provider.id, error })));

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
