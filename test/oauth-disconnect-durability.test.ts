import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { OAuthStore } from "../src/server/oauth-store.js";
import * as repository from "../src/server/config-file-repository.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { injectFileCommitFault } from "./helpers/file-commit-fault.js";
import { startApp } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

it.each([false, true])("preserves a committed disconnect durability failure during shutdown, queued refresh=%s", async queued => {
  const issuer = oauthTestProvider("qwen-code");
  const configPath = path.join(await makeConfigDir(), "synthetic.json");
  const store = await OAuthStore.load(configPath, issuer);
  const account = await issuer.authorize(store);
  let deliver!: () => void;
  if (queued) issuer.fetcher.mockImplementationOnce(() => new Promise(resolve => {
    deliver = () => resolve(Response.json({ access_token: "synthetic-rotated-access", refresh_token: "synthetic-rotated-refresh",
      expires_in: 3600, resource_url: "https://portal.qwen.ai" }));
  }));
  const refresh = queued ? store.refresh(account).catch(error => error) : Promise.resolve(null);
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = repository.writeFileAtomically;
  vi.spyOn(repository, "writeFileAtomically").mockImplementationOnce(async (...args) => {
    entered(); await gate; return original(...args);
  });
  injectFileCommitFault(path.join(path.dirname(configPath), "synthetic-oauth.json"), "directory-sync");
  const disconnect = store.disconnect(account).catch(error => error);
  await started;
  if (queued) { deliver(); await nextTurn(); }
  store.close();
  const drain = store.flush().then(() => null, error => error);
  release();
  const disconnectResult = await disconnect;
  expect(disconnectResult).toBeInstanceOf(repository.FileCommitError);
  expect(store.status(account)).toBe("disconnected");
  if (queued) expect(await refresh).toMatchObject({ status: 409 });
  expect(await drain).toBe(disconnectResult);
});

it.each(["none", "rotation", "failure-report"].flatMap(queued => [false, true].map(repair => ({ queued, repair }))))(
  "retains a real HTTP durability fault until a successful write, queued=$queued repair=$repair", async ({ queued, repair }) => {
  const issuer = oauthTestProvider("qwen-code");
  const app = await startApp(undefined, undefined, undefined, issuer);
  const store = app.config.oauth;
  const account = await issuer.authorize(store);
  let deliver!: () => void;
  if (queued !== "none") issuer.fetcher.mockImplementationOnce(() => new Promise((resolve, reject) => {
    deliver = () => queued === "failure-report" ? reject(new Error("synthetic issuer failure"))
      : resolve(Response.json({ access_token: "synthetic-rotated-access", refresh_token: "synthetic-rotated-refresh",
        expires_in: 3600, resource_url: "https://portal.qwen.ai" }));
  }));
  const refresh = queued !== "none" ? store.refresh(account).catch(error => error) : Promise.resolve(null);
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = repository.writeFileAtomically;
  vi.spyOn(repository, "writeFileAtomically").mockImplementationOnce(async (...args) => {
    entered(); await gate; return original(...args);
  });
  injectFileCommitFault(path.join(app.dir, "compactgate-oauth.json"), "directory-sync");
  const disconnect = fetch(`${app.url}/api/oauth/accounts/${account}`, {
    method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true })
  });
  await started;
  if (queued !== "none") { deliver(); await nextTurn(); }
  release();
  const response = await disconnect;
  expect(response.status).toBe(500);
  expect(await response.text()).toContain("durability could not be confirmed");
  if (queued === "rotation") expect(await refresh).toMatchObject({ status: 409 });
  if (queued === "failure-report") expect(await refresh).toBeInstanceOf(Error);
  expect(store.status(account)).toBe("disconnected");
  if (repair) {
    await expect(store.flush()).rejects.toBeInstanceOf(repository.FileCommitError);
    await store.disconnect(account);
    await expect(store.flush()).resolves.toBeUndefined();
    await expect(app.close()).resolves.toBeUndefined();
  } else {
    const shutdown = await app.close().then(() => null, error => error);
    expect(shutdown).toBeInstanceOf(repository.FileCommitError);
  }
});
