import { afterEach, expect, it, vi } from "vitest";
import { brotliCompressSync, deflateSync, zstdCompressSync } from "node:zlib";
import { readResponseId } from "../src/server/primary-failover-result.js";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { primaryRouteRequestContextFromBody } from "../src/server/primary-failover-context.js";
import { PrimaryFailoverState } from "../src/server/primary-failover.js";
import { providerStateBindingIdentityHashes, providerStateConversationHash } from "../src/server/provider-state-binding.js";
import { captureBody, postJson, startApp, startAppInDir, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

it.each(["read", "continue"])("relearns the owner from a successful native %s after restart", async operation => {
  const seen: string[] = [];
  const id = "conv_before_restart";
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    const key = String(req.headers.authorization);
    seen.push(key);
    if (key !== seen[0]) return writeJsonResponse(res, { error: { code: "conversation_not_found" } }, 404);
    writeJsonResponse(res, req.url?.includes("/conversations") ? { id, object: "conversation" }
      : { id: "resp_answer", object: "response", status: "completed", output: [] });
  });
  const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "spread",
    api_keys: ["A", "B"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) };
  const patch = { primary, primary_failover: { auto_schedule: true }, profile_scopes: { codex: {
    active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary, compact: DEFAULT_CONFIG.compact } }] } } };
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  let app = await startApp(upstream.url, undefined, patch);
  const settle = async (result: Response) => {
    expect(result.status, await result.text()).toBe(200);
    await waitForLogEntry(app.url, row => row.request_id === result.headers.get("x-compactgate-request-id"));
  };
  const turn = () => postJson(app.url, "/v1/responses", { model: "fixture", input: "continue", conversation: { id } });
  await settle(await postJson(app.url, "/v1/conversations", {}));
  await app.close();
  app = await startAppInDir(app.dir, upstream.url, undefined, patch);
  await settle(operation === "read" ? await fetch(app.url + "/v1/conversations/" + id) : await turn());
  random.mockReturnValue(0.999);
  await settle(await turn());
  expect(seen).toEqual(Array(3).fill("Bearer synthetic-A"));
});

it("does not learn an owner from a failed, deleted, translated or unattempted conversation", () => {
  const state = new PrimaryFailoverState({ random: () => 0 });
  const config = structuredClone(DEFAULT_CONFIG);
  const primary = { ...config.primary, api_key: "synthetic-A" };
  config.profile_scopes = { codex: { active_profile_id: "A", profiles: [{ id: "A", name: "A", created_at: "", updated_at: "",
    config: { primary, compact: config.compact } }] } };
  for (const scenario of ["no attempt", "deletion", "failed", "redirect", "translated"]) {
    primary.upstream_protocol = scenario === "translated" ? "openai_chat" : "openai_responses";
    const context = primaryRouteRequestContextFromBody(Buffer.alloc(0), {}, "/v1/conversations/conv_unknown", "primary",
      scenario === "deletion" ? "DELETE" : "GET");
    const selected = state.preview(config, context);
    state.reserveSelection(selected, true);
    expect(state.boundProfileId(context)).toBeNull();
    state.recordResult(selected, scenario === "no attempt" ? null : { status: scenario === "failed" ? 404 : scenario === "redirect" ? 302 : 200,
      errorSummary: scenario === "failed" ? "Not found" : null, responseBody: Buffer.from('{"id":"conv_unknown","object":"conversation"}') });
    expect(state.boundProfileId(context), scenario).toBeNull();
  }
});

it("does not let a concurrent late success take an existing remote conversation away from its owner", () => {
  let roll = 0;
  const state = new PrimaryFailoverState({ random: () => roll });
  const config = structuredClone(DEFAULT_CONFIG);
  const primary = { ...config.primary, api_key: "", key_strategy: "spread" as const,
    api_keys: ["A", "B"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) };
  config.profile_scopes = { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", created_at: "", updated_at: "",
    config: { primary, compact: config.compact } }] } };
  const context = primaryRouteRequestContextFromBody(Buffer.alloc(0), {}, "/v1/conversations/conv_existing", "primary", "GET");
  const first = state.preview(config, context);
  roll = 0.999;
  const late = state.preview(config, context);
  expect(first.candidateId).not.toBe(late.candidateId);
  state.reserveSelection(first, true);
  state.reserveSelection(late, true);
  for (const selection of [first, late]) state.recordResult(selection, { status: 200, errorSummary: null,
    responseBody: Buffer.from('{"id":"conv_existing","object":"conversation"}') });
  expect(state.boundProfileId(context)).toBe(first.candidateId);
});

it.each([["br", brotliCompressSync], ["deflate", deflateSync]] as const)(
  "reads JSON and SSE owner IDs from %s responses", (encoding, compress) => {
    for (const [type, body] of [["application/json", '{"id":"owner"}'],
      ["text/event-stream", 'data: {"response":{"id":"owner"}}\n\n']]) {
      expect(readResponseId({ status: 200, errorSummary: null, responseBody: compress(body),
        responseHeaders: { "content-encoding": encoding, "content-type": type } })).toBe("owner");
    }
  });

it("retains response ownership for a legacy zstd frame without an encoding header", () => {
  expect(readResponseId({ status: 200, errorSummary: null, responseBody: zstdCompressSync('{"id":"legacy"}') })).toBe("legacy");
});

it("sends conversation references and resource operations to their creating key without pinning unrelated turns", async () => {
  const keys: string[] = [];
  const id = "conv_synthetic";
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse(await captureBody(req) || "{}");
    const key = String(req.headers.authorization);
    keys.push(key);
    if (req.url === "/v1/conversations") return writeJsonResponse(res, { id, object: "conversation" });
    if (req.url?.startsWith("/v1/conversations/") || body.conversation) {
      if (key !== keys[0]) return writeJsonResponse(res, { error: { code: "conversation_not_found" } }, 404);
      if (!body.conversation) return writeJsonResponse(res, { id: "returned_resource_not_a_response" });
    }
    writeJsonResponse(res, { id: "resp_synthetic", status: "completed", output: [] });
  });
  const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "spread",
    api_keys: ["A", "B"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) };
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  const app = await startApp(upstream.url, undefined, { primary, primary_failover: { auto_schedule: true },
    profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary, compact: DEFAULT_CONFIG.compact } }] } } });
  const settle = async (response: Response) => {
    expect(response.status, await response.text()).toBe(200);
    await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
  };
  await settle(await postJson(app.url, "/v1/conversations", {}));
  random.mockReturnValue(0.999);
  for (const conversation of [id, { id }]) {
    await settle(await postJson(app.url, "/v1/responses", { input: "continue", conversation }));
  }
  for (const [method, suffix] of [["GET", ""], ["POST", ""], ["GET", "/items"], ["POST", "/items"],
    ["GET", "/items/item_1"], ["DELETE", "/items/item_1"], ["DELETE", ""]]) {
    await settle(await fetch(app.url + "/v1/conversations/conv%5Fsynthetic" + suffix, {
      method, headers: { "x-compactgate-session": "unrelated", "content-type": "application/json" },
      ...(method === "POST" ? { body: "{}" } : {})
    }));
  }
  expect(new Set(keys)).toEqual(new Set(["Bearer synthetic-A"]));
  await settle(await postJson(app.url, "/v1/responses", { input: "new", previous_response_id: "returned_resource_not_a_response" },
    { "x-compactgate-session": "unrelated" }));
  expect(keys.at(-1)).toBe("Bearer synthetic-B");
});

it("does not store item results as response IDs or confuse unfamiliar paths with conversation resources", () => {
  const context = (path: string, method: string) => primaryRouteRequestContextFromBody(Buffer.alloc(0), {}, path, "primary", method);
  const item = context("/v1/conversations/conv_A/items/item_B", "GET");
  const follow = primaryRouteRequestContextFromBody(Buffer.from('{"conversation":"conv_A"}'), {}, "/v1/responses");
  expect(providerStateBindingIdentityHashes(item, "item_B")).toEqual(providerStateBindingIdentityHashes(follow));
  for (const [path, method] of [["/conversations/conv_A/items", "DELETE"], ["/conversations/conv_A/other", "GET"],
    ["/conversations/%ZZ", "GET"], ["/conversations/conv_A/items/item_B", "POST"]]) {
    expect(context(path, method).remoteConversationId).toBeUndefined();
  }
});

it("binds only successful conversation creation, independently from response IDs and local histories", () => {
  let now = 0;
  const state = new PrimaryFailoverState({ now: () => now, random: () => 0 });
  const config = structuredClone(DEFAULT_CONFIG);
  config.primary.api_key = "synthetic-A";
  config.profile_scopes = { codex: { active_profile_id: "A", profiles: [{ id: "A", name: "A",
    created_at: "", updated_at: "", config: { primary: config.primary, compact: config.compact } }] } };
  const context = (path: string, body: unknown) => primaryRouteRequestContextFromBody(Buffer.from(JSON.stringify(body)), {}, path);
  const create = context("/conversations", {});
  const id = "shared-synthetic-id";
  const follow = context("/v1/responses", { conversation: { id } });
  const previous = context("/responses", { previous_response_id: id });
  const settle = (status: number) => {
    const selected = state.preview(config, create);
    state.reserveSelection(selected, true);
    state.recordResult(selected, { status, errorSummary: status === 200 ? null : "invalid request",
      responseBody: Buffer.from(JSON.stringify({ id, object: "conversation" })) });
    return selected.candidateId;
  };
  settle(400);
  expect(state.boundProfileId(follow)).toBeNull();
  const owner = settle(200);
  expect(owner).not.toBeNull();
  expect(state.boundProfileId(follow)).toBe(owner);
  expect(state.boundProfileId(previous)).toBeNull();
  expect(providerStateBindingIdentityHashes(create, id)).toEqual(providerStateBindingIdentityHashes(follow));
  expect(providerStateBindingIdentityHashes(follow)).not.toEqual(providerStateBindingIdentityHashes(previous));
  expect(providerStateConversationHash(follow)).toBeNull();
  now += 2 * 60 * 60_000 + 1;
  expect(state.boundProfileId(follow)).toBeNull();
});
