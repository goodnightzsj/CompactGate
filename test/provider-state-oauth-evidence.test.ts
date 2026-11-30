import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { afterEach, expect, it, vi } from "vitest";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

it.each([false, true])("keeps recovery evidence for the same OAuth account after token refresh=%s", async refresh => {
  const authorizations: string[] = [];
  const attempts: string[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body);
    authorizations.push(String(req.headers.authorization));
    if (body.metadata?.seed) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ type: "response.done", response: {
        id: "resp_seed", status: "completed", output: []
      } })}\n\n`);
      return;
    }
    const reasoning = body.input.find((item: { type?: string }) => item.type === "reasoning");
    attempts.push(reasoning ? Object.hasOwn(reasoning, "encrypted_content") ? "original" : "cpa" : "cross_domain");
    writeJsonResponse(res, { error: { message: "Synthetic gateway failure." } }, 502);
  });
  vi.spyOn(https, "request").mockImplementation(((target: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) =>
    http.request(new URL(target.pathname + target.search, upstream.url), {
      ...options, agent: undefined, headers: { ...options.headers, host: target.host }
    }, callback)) as typeof https.request);
  const issuer = oauthTestProvider("openai-codex");
  const app = await startApp(undefined, undefined, { primary_failover: { auto_schedule: false } }, issuer);
  const account = await issuer.authorize(app.config.oauth);
  await app.config.saveOAuthProfile("codex", account, "Synthetic evidence", "synthetic", app.config.revision);
  await app.config.applyProfile("codex", app.config.toPublicConfig().profile_scopes.codex.profiles[0].id);
  const seed = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "Seed.", metadata: { seed: true } },
    { "x-compactgate-session": "oauth-evidence-seed" });
  expect(seed.status, await seed.text()).toBe(200);
  await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
  if (refresh) await app.config.oauth.refresh(account);
  for (let index = 0; index < 2; index++) {
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", store: false, input: [
      { type: "reasoning", encrypted_content: "synthetic-opaque-state", summary: [] },
      { type: "message", role: "user", content: "Continue." }
    ] }, { "x-compactgate-session": "oauth-evidence-unknown" });
    expect(response.status, await response.text()).toBe(502);
    await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  }
  expect(authorizations[0] !== authorizations[1]).toBe(refresh);
  expect(attempts).toEqual(["original", "original", "cpa", "cross_domain"]);
});
