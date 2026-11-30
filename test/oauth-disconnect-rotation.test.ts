import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { OAuthStore } from "../src/server/oauth-store.js";
import * as repository from "../src/server/config-file-repository.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";

afterEach(() => vi.restoreAllMocks());

it.each([false, true])("retains an accepted rotation when an overlapping disconnect fails=%s", async fails => {
  const issuer = oauthTestProvider("qwen-code");
  const store = await OAuthStore.load(path.join(await makeConfigDir(), "synthetic.json"), issuer);
  const account = await issuer.authorize(store);
  const other = await issuer.authorize(store);
  issuer.advance(3_550_000);
  let grant = "synthetic-refresh";
  const attempts: string[] = [];
  issuer.fetcher.mockImplementation(async (_url, options) => {
    const submitted = new URLSearchParams(String(options?.body)).get("refresh_token") ?? "";
    attempts.push(submitted);
    if (submitted !== grant) return Response.json({ error: "invalid_grant" }, { status: 400 });
    grant = "synthetic-rotated-refresh";
    return Response.json({ access_token: "synthetic-rotated-access", refresh_token: grant,
      expires_in: 3600, resource_url: "https://portal.qwen.ai" });
  });
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const originalWrite = repository.writeFileAtomically;
  const write = vi.spyOn(repository, "writeFileAtomically").mockImplementationOnce(async (...args) => {
    entered(); await gate; return originalWrite(...args);
  });
  const otherWrite = store.disconnect(other);
  await started;
  const refresh = store.refresh(account).catch(error => error);
  await nextTurn();
  expect(attempts).toEqual(["synthetic-refresh"]);
  const fault = new Error("synthetic failed disconnect write");
  if (fails) write.mockImplementation(async (...args) => {
    const saved = JSON.parse(String(args[1])) as { accounts: Array<{ id: string; state: string }> };
    if (saved.accounts.some(item => item.id === account && item.state === "disconnected")) throw fault;
    return originalWrite(...args);
  });
  const disconnect = store.disconnect(account).catch(error => error);
  release();
  await otherWrite;
  expect(await refresh).toMatchObject({ refresh_token: "synthetic-rotated-refresh" });
  expect(await disconnect).toBe(fails ? fault : undefined);
  try {
    if (fails) {
      expect(store.status(account)).toBe("connected");
      const retry = await store.credentials(account).then(tokens => ({ refresh: tokens.refresh_token }), error => ({ error: error.message }));
      expect({ retry, attempts, status: store.status(account) }).toEqual({ retry: { refresh: "synthetic-rotated-refresh" },
        attempts: ["synthetic-refresh"], status: "connected" });
    } else {
      expect(store.status(account)).toBe("disconnected");
      await expect(store.credentials(account)).rejects.toThrow("disconnected");
      expect(attempts).toEqual(["synthetic-refresh"]);
    }
  } finally {
    store.close();
    if (fails) await expect(store.flush()).rejects.toBe(fault);
    else await store.flush();
  }
});
