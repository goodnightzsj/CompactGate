import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import { startApp } from "./helpers/server-test-utils.js";
import { injectFileCommitFault } from "./helpers/file-commit-fault.js";

afterEach(() => vi.restoreAllMocks());

it.each(["none", "file-sync", "directory-sync"] as const)("HTTP disconnect commits before discarding an in-flight grant, fault=%s", async fault => {
  const issuer = oauthTestProvider("qwen-code");
  const app = await startApp(undefined, undefined, undefined, issuer);
  const store = app.config.oauth;
  const id = await issuer.authorize(store);
  issuer.advance(3_550_000);
  let enter!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  let deliver!: () => void;
  let grant = "synthetic-refresh";
  const attempts: string[] = [];
  issuer.fetcher.mockImplementation(async (_url, options) => {
    const submitted = new URLSearchParams(String(options?.body)).get("refresh_token") ?? "";
    attempts.push(submitted);
    if (submitted !== grant) return Response.json({ error: "invalid_grant" }, { status: 400 });
    grant = "synthetic-rotated-grant";
    enter();
    return new Promise<Response>((resolve, reject) => {
      deliver = () => resolve(Response.json({ access_token: "synthetic-new-access", refresh_token: grant,
        expires_in: 3600, resource_url: "https://portal.qwen.ai" }));
      options?.signal?.addEventListener("abort", () => reject(new Error("synthetic cancelled fetch")), { once: true });
    });
  });
  const refreshing = store.refresh(id).catch(error => error);
  await started;
  if (fault !== "none") injectFileCommitFault(path.join(app.dir, "compactgate-oauth.json"), fault);
  const disconnected = await fetch(`${app.url}/api/oauth/accounts/${id}`, {
    method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true })
  });
  expect(disconnected.status).toBe(fault === "none" ? 200 : 500);
  await disconnected.text();
  deliver();
  await refreshing;
  const credentials = await store.credentials(id).then(tokens => ({ token: tokens.refresh_token }),
    error => ({ rejected: true, error: error.message }));
  if (fault === "file-sync") expect({ credentials, attempts, status: store.status(id) }).toEqual({
    credentials: { token: "synthetic-rotated-grant" }, attempts: ["synthetic-refresh"], status: "connected"
  });
  else {
    expect(credentials).toMatchObject({ rejected: true });
    expect(store.status(id)).toBe("disconnected");
    expect(attempts).toEqual(["synthetic-refresh"]);
  }
  if (fault === "directory-sync") {
    await expect(store.flush()).rejects.toMatchObject({ name: "FileCommitError" });
    await store.disconnect(id);
  }
});
