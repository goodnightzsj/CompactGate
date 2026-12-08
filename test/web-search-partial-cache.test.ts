import { expect, it } from "vitest";
import { encodeSearchResponse } from "../src/server/web-search-wire.js";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const response = { status: "completed", output: [] };
const message = { content: [], stop_reason: "end_turn" };
const clients = ["openai_responses", "anthropic_messages"] as const;

it.each([
  {}, { input_tokens_details: { cached_tokens: 6 } }, { input_tokens_details: { cache_write_tokens: 2 } }
])("preserves derived totals when another search round omits cache components: %j", details => {
  const inclusive = { input_tokens: 12, output_tokens: 3, ...details };
  for (const cache of [{ cached_input_tokens: 8 }, { cache_read_input_tokens: 6 }]) {
    const additive = { input_tokens: 4, output_tokens: 3, cache_creation_input_tokens: 2, ...cache };
    for (const upstream of clients) for (const usages of [[inclusive, additive], [additive, inclusive]]) {
      const actual = JSON.parse(encodeSearchResponse(upstream === "openai_responses" ? response : message,
        upstream, "anthropic_messages", false, usages).body.toString()).usage;
      expect(normalizeUsageRecord(actual).totalTokens, JSON.stringify(actual)).toBe(30);
      if (!("input_tokens_details" in details) || !("cache_write_tokens" in details.input_tokens_details!)) {
        expect(actual.cache_creation_input_tokens).toBeUndefined();
      }
    }
  }
});

it.each([false, true])("retains aggregate cache totals with explicit total=%s and unknown reads", explicit => {
  for (const alias of [{ cached_input_tokens: 8 }, { input_tokens_details: { cached_tokens: 8 } }]) {
    const partial = { input_tokens: 4, output_tokens: 3, cache_creation_input_tokens: 2, ...alias,
      ...(explicit ? { total_tokens: 15 } : {}) };
    const inclusive = { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 } };
    for (const usages of [[partial, partial], [partial, inclusive], [inclusive, partial]]) {
      const actual = JSON.parse(encodeSearchResponse(response, "openai_responses", "anthropic_messages", false, usages).body.toString()).usage;
      expect(actual.cache_read_input_tokens).toBeUndefined();
      expect(normalizeUsageRecord(actual), JSON.stringify(actual)).toMatchObject({ inputTokens: 8, outputTokens: 6,
        cachedInputTokens: 16, cacheCreationInputTokens: 4, cacheReadInputTokens: null, totalTokens: 30 });
    }
  }
});

it.each(clients)("preserves known aggregate token totals when converting search rounds to %s", client => {
  const upstream = client === "openai_responses" ? "anthropic_messages" : "openai_responses";
  const usage = { input_tokens: 4, output_tokens: 3, cache_creation_input_tokens: 2,
    cached_input_tokens: 8, total_tokens: 15 };
  const encoded = encodeSearchResponse(upstream === "openai_responses" ? response : message,
    upstream, client, false, [usage, usage]);
  const actual = JSON.parse(encoded.body.toString()).usage;
  expect(normalizeUsageRecord(actual).totalTokens, JSON.stringify(actual)).toBe(30);
});

it("keeps known cache totals consistent between the Claude HTTP response and request log", async () => {
  let searches = 0;
  const mcp = await startUpstream(async (req, res) => {
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    if (req.method === "DELETE") { res.writeHead(200).end(); return; }
    const rpc = JSON.parse(await captureBody(req));
    if (rpc.id === undefined) { res.writeHead(202).end(); return; }
    let result: unknown;
    if (rpc.method === "initialize") result = { protocolVersion: rpc.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: "synthetic-search", version: "1" } };
    else if (rpc.method === "tools/list") result = { tools: [{ name: "search", inputSchema: {
      type: "object", properties: { query: { type: "string" } }, required: ["query"]
    } }] };
    else { searches++; result = { content: [{ type: "text", text: "Synthetic search result" }] }; }
    writeJsonResponse(res, { jsonrpc: "2.0", id: rpc.id, result });
  });
  const model = await startUpstream(async (req, res) => {
    const request = JSON.parse(await captureBody(req));
    const final = request.input.some((item: Record<string, unknown>) => item.type === "function_call_output");
    writeJsonResponse(res, { id: final ? "resp_final" : "resp_search", object: "response", model: "synthetic-model",
      status: "completed", output: final
        ? [{ type: "message", id: "msg_final", status: "completed", role: "assistant",
            content: [{ type: "output_text", text: "Synthetic answer", annotations: [] }] }]
        : [{ type: "function_call", id: "fc_search", call_id: "call_search", status: "completed",
            name: "compactgate_web_search", arguments: '{"query":"synthetic query"}' }],
      usage: { input_tokens: 4, output_tokens: 3, cached_input_tokens: 8, cache_creation_input_tokens: 2, total_tokens: 15 }
    });
  });
  const app = await startApp(model.url, model.url, {
    claude: { base_url: model.url, api_key: "synthetic-key", upstream_protocol: "openai_responses" },
    web_search_fallback: { mysearch: { url: mcp.url, authorization_env: "", tool_name: "search" },
      tavily: { url: "", authorization_env: "", tool_name: "tavily_search" } }
  });
  const reply = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic-model", max_tokens: 32,
    messages: [{ role: "user", content: "Search and answer" }], tools: [{ type: "web_search_20250305", name: "web_search" }] });
  expect(reply.status).toBe(200);
  const actual = await reply.json();
  const log = await waitForLogEntry(app.url, entry => entry.web_search_recovery?.outcome === "success");
  expect(searches).toBe(1);
  expect(log.total_tokens).toBe(30);
  expect(normalizeUsageRecord(actual.usage).totalTokens, JSON.stringify(actual.usage)).toBe(log.total_tokens);
});

it.each(clients)("preserves the total across additive and inclusive source shapes for %s", client => {
  const cases = [
    { input_tokens: 4, output_tokens: 3, cache_read_input_tokens: 6, cache_creation_input_tokens: 2 },
    { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 } },
    { input_tokens: 12, output_tokens: 1, cache_read_output_tokens: 2,
      input_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 } },
    { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 },
      output_tokens_details: { cached_tokens: 2 } }
  ];
  for (const upstream of clients) for (const first of cases) for (const second of cases) {
    const encoded = encodeSearchResponse(upstream === "openai_responses" ? response : message,
      upstream, client, false, [first, second]);
    const actual = JSON.parse(encoded.body.toString()).usage;
    expect(normalizeUsageRecord(actual).totalTokens, JSON.stringify({ upstream, first, second, actual })).toBe(30);
  }
});
