import { afterEach, expect, it, vi } from "vitest";
import { ClaudeKeyPoolState } from "../src/server/claude-key-pool.js";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const keys = ["A", "B"].map(id => ({ id, label: `Label ${id}`, enabled: true, api_key: `synthetic-${id}` }));
afterEach(() => vi.restoreAllMocks());

it.each([200, 401])("keeps the named key's HTTP %s result and label when its pool grows", async firstStatus => {
  const seen: string[] = [];
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    const key = String(req.headers["x-api-key"]);
    seen.push(key);
    if (firstStatus === 401 && key === keys[0].api_key) {
      return writeJsonResponse(res, { type: "error", error: { type: "authentication_error", message: "Synthetic key disabled" } }, 401);
    }
    writeJsonResponse(res, { type: "message", id: "msg_fixture", role: "assistant", model: "fixture",
      content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } });
  });
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  const app = await startApp(undefined, undefined, { claude: { primary: { api_key: "", api_key_env: "", base_url: upstream.url,
    upstream_protocol: "anthropic_messages", key_strategy: "spread", api_keys: [keys[0]] } } });
  const send = async (session: string) => {
    const response = await postJson(app.url, "/anthropic/v1/messages", { model: "fixture", max_tokens: 10,
      messages: [{ role: "user", content: "Hello" }] }, { "x-claude-code-session-id": session });
    await response.text();
    return waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  };
  expect.soft(await send("same")).toMatchObject({ status: firstStatus, key_name: "Label A" });
  await app.config.patch({ claude: { primary: { api_keys: keys } } });
  random.mockReturnValue(firstStatus === 401 ? 0 : 0.999);
  const owner = firstStatus === 401 ? "B" : "A";
  expect(await send("same")).toMatchObject({ status: 200, key_name: `Label ${owner}` });
  expect(await send("new")).toMatchObject({ status: 200, key_name: "Label B" });
  expect(seen).toEqual(["A", owner, "B"].map(id => `synthetic-${id}`));
});

it("leaves direct and absent keys untouched; previews and unsent requests never establish ownership", () => {
  const state = new ClaudeKeyPoolState({ random: () => 0.999 });
  const config = structuredClone(DEFAULT_CONFIG);
  const primary = config.claude.primary;
  const headers = { "x-session-id": "synthetic-session" };
  primary.api_key = "synthetic-direct";
  expect(state.select(config, null, headers)).toBeNull();
  primary.api_key = "";
  expect(state.select(config, null, headers)).toBeNull();
  primary.key_strategy = "spread";
  primary.api_keys = [keys[0]];
  const preview = state.select(config, "pool", headers, false);
  expect(preview?.keyId).toBe("A");
  state.recordResult(preview, { status: 401, responseHeaders: {} });
  state.recordResult(state.select(config, "pool", headers), null);
  expect(state.blockState("pool", "A")).toBeNull();
  expect(state.stickinessSize()).toBe(0);
  primary.api_keys.push(keys[1]);
  expect(state.select(config, "pool", headers)?.keyId).toBe("B");
});
