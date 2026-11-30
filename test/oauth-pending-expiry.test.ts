import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { OAuthStore } from "../src/server/oauth-store.js";
import * as repository from "../src/server/config-file-repository.js";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  { delay: 0, rejected: false },
  { delay: 3_540_000, rejected: false },
  { delay: 3_601_000, rejected: false },
  { delay: 3_601_000, rejected: true }
])("rechecks committed pending rotations before serving concurrent requests: $delay ms / rejected=$rejected", async ({ delay, rejected }) => {
  const issuer = oauthTestProvider("qwen-code");
  const store = await OAuthStore.load(path.join(await makeConfigDir(), "synthetic.json"), issuer);
  const id = await issuer.authorize(store);
  let grant = "synthetic-refresh";
  let generation = 0;
  const attempts: string[] = [];
  issuer.fetcher.mockImplementation(async (_url, options) => {
    const submitted = new URLSearchParams(String(options?.body)).get("refresh_token") ?? "";
    attempts.push(submitted);
    if (submitted !== grant || rejected && generation > 0) return Response.json({ error: "invalid_grant" }, { status: 400 });
    grant = `synthetic-rotated-${++generation}`;
    return Response.json({ access_token: `synthetic-access-${generation}`, refresh_token: grant,
      expires_in: 3600, resource_url: "https://portal.qwen.ai" });
  });
  const originalWrite = repository.writeFileAtomically;
  const write = vi.spyOn(repository, "writeFileAtomically").mockRejectedValueOnce(new Error("synthetic disk full"))
    .mockRejectedValueOnce(new Error("synthetic disk still full"));
  try {
    await expect(store.refresh(id)).rejects.toBeInstanceOf(AggregateError);
    expect(attempts).toEqual(["synthetic-refresh"]);
    issuer.advance(delay);
    write.mockImplementation(originalWrite);
    const results = await Promise.allSettled([store.credentials(id), store.credentials(id), store.credentials(id)]);
    for (const result of results) {
      if (rejected) expect(result).toMatchObject({ status: "rejected" });
      else {
        expect(result.status).toBe("fulfilled");
        if (result.status === "fulfilled") {
          expect(result.value.expires_at).toBeGreaterThan(issuer.now() + 60_000);
          expect(result.value.refresh_token).toBe(grant);
        }
      }
    }
    expect(attempts).toEqual(delay === 0 ? ["synthetic-refresh"] : ["synthetic-refresh", "synthetic-rotated-1"]);
    if (rejected) await expect(store.credentials(id)).rejects.toThrow(/requires authorization/);
  } finally { store.close(); await store.flush(); }
});
