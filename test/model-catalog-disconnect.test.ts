import path from "node:path";
import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { ClientIdentityStore } from "../src/server/client-identity-store.js";
import { CodexVersionMonitor } from "../src/server/codex-version.js";
import { createCompactGateServer, createRequestLogger } from "../src/server/http.js";
import { fetchOAuthModels } from "../src/server/oauth-transport.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { listen } from "./helpers/server-test-lifecycle.js";
import { startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";

afterEach(() => vi.restoreAllMocks());

it.each(["openai", "claude", "oauth"].flatMap(scope => [false, true].map(paginated => ({ scope, paginated }))))(
  "releases the $scope catalog on disconnect (pagination=$paginated)", async ({ scope, paginated }) => {
    let entered!: () => void;
    const requested = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    let upstreamClosed = false;
    let calls = 0;
    const upstream = await startUpstream((_req, res) => {
      if (++calls === 1 && paginated) return writeJsonResponse(res, { data: ["first"], has_more: true, last_id: "first" });
      res.once("close", () => { upstreamClosed = true; });
      release = () => writeJsonResponse(res, { data: ["synthetic-model"] });
      entered();
    });
    const dir = await makeConfigDir();
    const issuer = oauthTestProvider(paginated ? "kimi-code" : "openrouter");
    const config = await ConfigStore.load(path.join(dir, "config.json"), issuer);
    const route = { base_url: upstream.url, upstream_protocol: "anthropic_messages" };
    await config.patch({ primary: route, claude: { primary: route }, timeouts: { primary_ms: 20_000, claude_ms: 20_000 } });
    const accountId = scope === "oauth" ? await issuer.authorize(config.oauth) : "";
    if (scope === "oauth") {
      vi.spyOn(https, "request").mockImplementation(((url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) =>
        http.request(new URL(url.pathname + url.search, upstream.url), { ...options, agent: undefined }, callback)) as typeof https.request);
    }
    const identity = new ClientIdentityStore({ statePath: path.join(dir, "identity.json"), fetchLatestVersion: async () => null });
    const logger = createRequestLogger(config);
    const closeLogger = vi.spyOn(logger, "close");
    const server = await createCompactGateServer(config, logger, undefined, undefined, undefined,
      new CodexVersionMonitor({ probe: () => null }), identity);
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected isolated TCP server");
    const client = new AbortController();
    const endpoint = scope === "oauth" ? `/api/oauth/accounts/${accountId}/models` : `/api/${scope}/models`;
    const response = fetch(`http://127.0.0.1:${address.port}${endpoint}`, { signal: client.signal })
      .then(() => "received", () => "cancelled");
    let shutdown: Promise<void> | undefined;
    let drained = false;
    try {
      await requested;
      client.abort();
      expect(await response).toBe("cancelled");
      const httpClosed = once(server, "close");
      shutdown = server.shutdown(20).then(() => { drained = true; });
      await httpClosed;
      await vi.waitFor(() => expect({ drained, upstreamClosed, loggerClosed: closeLogger.mock.calls.length > 0 })
        .toEqual({ drained: true, upstreamClosed: true, loggerClosed: true }), { timeout: 1000, interval: 20 });
      expect(calls).toBe(paginated ? 2 : 1);
    } finally {
      release();
      await (shutdown ?? server.shutdown(20));
      expect(closeLogger).toHaveBeenCalledOnce();
    }
  });

it("cancels an OAuth catalog wait while another caller completes the shared refresh", async () => {
  const issuer = oauthTestProvider("kimi-code");
  const app = await startApp(undefined, undefined, {}, issuer);
  const accountId = await issuer.authorize(app.config.oauth);
  await app.config.saveOAuthProfile("codex", accountId, "Synthetic", "fixture", app.config.revision);
  await app.config.applyProfile("codex", app.config.toPublicConfig().profiles[0].id);
  issuer.advance(3_550_000);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fetchToken = issuer.fetcher.getMockImplementation()!;
  issuer.fetcher.mockImplementationOnce(async (...args) => { await gate; return fetchToken(...args); });
  const refreshCalls = issuer.fetcher.mock.calls.length;
  let catalogCalls = 0;
  const upstream = await startUpstream((_req, res) => { catalogCalls++; writeJsonResponse(res, { data: ["fixture"] }); });
  vi.spyOn(https, "request").mockImplementation(((url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) =>
    http.request(new URL(url.pathname + url.search, upstream.url), { ...options, agent: undefined }, callback)) as typeof https.request);
  const controller = new AbortController();
  const route = app.config.get().primary;
  let settled = false;
  const cancelled = fetchOAuthModels(route, app.config.oauth, 5000, undefined, controller.signal)
    .then(result => { settled = true; return result; });
  const surviving = fetchOAuthModels(route, app.config.oauth, 5000);
  try {
    controller.abort();
    await expect.poll(() => settled, { timeout: 1000 }).toBe(true);
    expect(await cancelled).toMatchObject({ models: [], error: expect.any(String) });
    expect(catalogCalls).toBe(0);
  } finally { release(); }
  expect(await surviving).toMatchObject({ models: ["fixture"], error: null });
  await cancelled;
  expect(catalogCalls).toBe(1);
  expect(issuer.fetcher.mock.calls.length - refreshCalls).toBe(1);
});
