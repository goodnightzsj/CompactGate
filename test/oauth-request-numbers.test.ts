import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAUTH_PROVIDERS, type OAuthProviderId } from "../src/shared/oauth.js";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import { OAuthStore } from "../src/server/oauth-store.js";
import { prepareOAuthRequest } from "../src/server/oauth-transport.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import { captureRequest, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

const stores: OAuthStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) { store.close(); await store.flush(); }
  vi.restoreAllMocks();
});

const integers = ["9007199254740991", "9007199254740993"] as const;

function schema(integer: string) {
  // The exact JSON token is deliberately constructed without Number or JSON.parse.
  return `{"type":"object","properties":{"record_id":{"type":"integer","enum":[${integer}]}},"required":["record_id"],"additionalProperties":false}`;
}

function bodyFor(provider: OAuthProviderId, integer: string) {
  const parameters = schema(integer);
  if (provider === "openai-codex") {
    return `{"model":"audit-model","input":"Look up the exact record.","tools":[{"type":"function","name":"lookup","description":"Look up a record.","strict":true,"parameters":${parameters}}],"stream":false}`;
  }
  if (provider === "kimi-code") {
    return `{"model":"audit-model","max_tokens":32,"messages":[{"role":"user","content":"Look up the exact record."}],"tools":[{"name":"lookup","description":"Look up a record.","input_schema":${parameters}}],"stream":false}`;
  }
  return `{"model":"audit-model","messages":[{"role":"user","content":"Look up the exact record."}],"tools":[{"type":"function","function":{"name":"lookup","description":"Look up a record.","strict":true,"parameters":${parameters}}}],"stream":false}`;
}

describe("exact schema integers at the OAuth request owner", () => {
  it.each(OAUTH_PROVIDERS.flatMap(({ id }) => integers.map(integer => ({ provider: id, integer }))))
    ("$provider preserves JSON Schema enum $integer", async ({ provider, integer }) => {
      const issuer = oauthTestProvider(provider);
      const store = await OAuthStore.load(path.join(await makeConfigDir(), "synthetic.json"), issuer);
      stores.push(store);
      const id = await issuer.authorize(store);
      const account = store.get(id)!;
      const route = { ...DEFAULT_CONFIG.primary, base_url: account.base_url,
        upstream_protocol: account.upstream_protocol, oauth_account_id: id };
      const endpoint = provider === "openai-codex" ? "/responses" : provider === "kimi-code" ? "/v1/messages" : "/chat/completions";
      const raw = bodyFor(provider, integer);
      const request = { upstream: new URL(account.base_url + endpoint), upstreamBody: Buffer.from(raw),
        requestHeaders: {} as Record<string, string> };
      await expect(prepareOAuthRequest(route, store, request)).resolves.toBe(provider);
      expect(request.upstreamBody.toString()).toContain(`"enum":[${integer}]`);
      if (provider !== "openai-codex") expect(request.upstreamBody.toString()).toBe(raw);
      else expect(request.upstreamBody.toString()).toContain('"stream":true');
    });
});

describe("exact schema integers through HTTP ingress and Codex OAuth", () => {
  it.each([false, true].flatMap(oauth => integers.map(integer => ({ oauth, integer }))))
    ("oauth=$oauth preserves schema $integer at the captured upstream", async ({ oauth, integer }) => {
      const captured: string[] = [];
      const upstream = await startUpstream(async (req, res) => {
        captured.push((await captureRequest(req)).body);
        if (oauth) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end('data: {"type":"response.done","response":{"id":"audit-response","status":"completed","model":"audit-model","output":[]}}\n\n');
        } else writeJsonResponse(res, { id: "audit-response", status: "completed", model: "audit-model", output: [] });
      });
      if (oauth) vi.spyOn(https, "request").mockImplementation(((target: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => {
        if (!(target instanceof URL) || target.origin !== "https://chatgpt.com") throw new Error("Unexpected audit TLS destination.");
        return http.request(new URL(target.pathname + target.search, upstream.url), {
          ...options, agent: undefined, headers: { ...options.headers, host: target.host }
        }, callback);
      }) as typeof https.request);
      const issuer = oauthTestProvider("openai-codex");
      const app = await startApp(`${upstream.url}/v1`, undefined, {
        primary: { api_key: "synthetic-manual-key", api_key_env: "" },
        primary_failover: { auto_schedule: false, state_portability: "off" }
      }, issuer);
      if (oauth) {
        const id = await issuer.authorize(app.config.oauth);
        await app.config.saveOAuthProfile("codex", id, "audit-oauth", "audit-model", app.config.revision);
        await app.config.applyProfile("codex", app.config.toPublicConfig().profile_scopes.codex.profiles[0].id);
      }
      const raw = bodyFor("openai-codex", integer);
      const response = await fetch(`${app.url}/v1/responses`, {
        method: "POST", headers: { "content-type": "application/json" }, body: raw
      });
      const responseText = await response.text();
      expect(response.status, responseText).toBe(200);
      expect(captured).toHaveLength(1);
      expect(captured[0]).toContain(`"enum":[${integer}]`);
    });
});
