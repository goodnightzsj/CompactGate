import http from "node:http";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { OAuthStore } from "../src/server/oauth-store.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

afterEach(() => vi.restoreAllMocks());

it.each(["abort", "close", "listening", "error"])("settles Codex callback startup on %s", async outcome => {
  const fetcher = vi.fn<typeof fetch>();
  const store = await OAuthStore.load(path.join(await makeConfigDir(), "synthetic.json"), { fetcher });
  const controller = new AbortController();
  let callback: http.Server | undefined;
  const listen = vi.spyOn(http.Server.prototype, "listen").mockImplementation(function(this: http.Server, ...args: unknown[]) {
    callback = this;
    const listener = args.at(-1);
    if (typeof listener === "function") this.once("listening", listener as () => void);
    return this;
  });
  try {
    const started = store.start({ provider: "openai-codex", method: "browser", label: "Synthetic" }, "http://127.0.0.1:1", controller.signal);
    let settled = false;
    const result = started.then(value => { settled = true; return value; }, error => { settled = true; return error as Error; });
    await nextTurn();
    expect(listen).toHaveBeenCalledOnce();
    if (outcome === "abort") controller.abort();
    else if (outcome === "close") store.close();
    else if (outcome === "error") callback!.emit("error", new Error("synthetic listen failure"));
    else callback!.emit("listening");
    await nextTurn();
    expect(settled).toBe(true);
    const value = await result;
    if (outcome === "listening") expect(value).toMatchObject({ status: "pending" });
    else expect(value).toMatchObject({ status: outcome === "close" ? 503 : 409 });
    expect(store.list()).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  } finally { store.close(); }
});
