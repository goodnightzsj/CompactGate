import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { hashProviderStateIdentity } from "../src/server/provider-state-binding.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["GET", "DELETE", "DELETE-item", "POST"])("persists remote conversation ownership only from evidence: %s", async operation => {
  const method = operation === "DELETE-item" ? "DELETE" : operation;
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    writeJsonResponse(res, { id: "conv_fixture", object: "conversation", ...(method === "DELETE" ? { deleted: true } : {}) });
  });
  const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "synthetic" };
  const app = await startApp(upstream.url, undefined, { primary, primary_failover: { auto_schedule: false },
    profile_scopes: { codex: { active_profile_id: "fixture", profiles: [{ id: "fixture", name: "fixture", config: { primary, compact: DEFAULT_CONFIG.compact } }] } } });
  const response = method === "POST" ? await postJson(app.url, "/v1/conversations", {})
    : await fetch(app.url + "/v1/conversations/conv_fixture" + (operation === "DELETE-item" ? "/items/item_fixture" : ""), { method });
  expect(response.status).toBe(200);
  await response.text();
  await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"), { readOnly: true });
  try {
    const saved = db.prepare("SELECT profile_id FROM provider_state_bindings WHERE identity_hash=?")
      .get(hashProviderStateIdentity("remote_conversation", "conv_fixture"));
    expect(Boolean(saved)).toBe(method !== "DELETE");
  } finally { db.close(); }
});

it.each([false, true])("a deletion cannot supply cross-domain recovery evidence (deleted=%s)", async deleted => {
  const seen: unknown[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const raw = await captureBody(req);
    const body = raw ? JSON.parse(raw) : {};
    if (req.method === "DELETE") return writeJsonResponse(res, { id: "item_fixture", object: "conversation.item.deleted", deleted: true });
    if (body.conversation) {
      seen.push(body);
      return writeJsonResponse(res, { error: { message: "Synthetic upstream gateway failed." } }, 502);
    }
    writeJsonResponse(res, { id: "resp_warm", status: "completed", output: [] });
  });
  const profiles = ["A", "B"].map(id => ({ id, name: id, config: {
    primary: { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "synthetic-" + id, state_domain_id: "synthetic-" + id },
    compact: DEFAULT_CONFIG.compact
  } }));
  const app = await startApp(upstream.url, undefined, { primary_failover: { auto_schedule: false },
    profile_scopes: { codex: { active_profile_id: "A", profiles } } });
  const settle = async (response: Response) => {
    await response.text();
    return waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  };
  await settle(await postJson(app.url, "/v1/responses", { model: "fixture", input: "warm" }, { "x-compactgate-profile": "A" }));
  if (deleted) await settle(await fetch(app.url + "/v1/conversations/conv_fixture/items/item_fixture", {
    method: "DELETE", headers: { "x-compactgate-profile": "B" }
  }));
  const original = { model: "fixture", conversation: "conv_fixture", input: [
    { type: "reasoning", encrypted_content: "synthetic-seal", summary: [] }, { role: "user", content: "continue" }
  ] };
  const log = await settle(await postJson(app.url, "/v1/responses", original, { "x-compactgate-profile": "A" }));
  expect.soft(log.provider_state_portability?.source_profile_id).toBeNull();
  expect(seen).toEqual([original]);
});

it.each(["", "/items/item_fixture"])("deletion preserves an existing binding unchanged: %s", async suffix => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    writeJsonResponse(res, { id: "conv_fixture", object: "conversation", deleted: req.method === "DELETE" });
  });
  const profiles = ["A", "B"].map(id => ({ id, name: id, config: {
    primary: { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "synthetic-" + id }, compact: DEFAULT_CONFIG.compact
  } }));
  const app = await startApp(upstream.url, undefined, { primary_failover: { auto_schedule: false },
    profile_scopes: { codex: { active_profile_id: "A", profiles } } });
  const request = async (method: string, profile: string, resource: string) => {
    const response = await fetch(app.url + "/v1/conversations/conv_fixture" + resource,
      { method, headers: { "x-compactgate-profile": profile } });
    expect(response.status).toBe(200);
    await response.text();
    await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  };
  await request("GET", "A", "");
  const db = new DatabaseSync(path.join(app.dir, "compactgate-logs.sqlite"), { readOnly: true });
  try {
    const query = db.prepare("SELECT * FROM provider_state_bindings WHERE identity_hash=?");
    const key = hashProviderStateIdentity("remote_conversation", "conv_fixture");
    const before = query.get(key);
    expect(before?.profile_id).toBe("A");
    await request("DELETE", "B", suffix);
    expect(query.get(key)).toEqual(before);
  } finally { db.close(); }
});
