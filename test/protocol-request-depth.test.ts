import { expect, it } from "vitest";
import { detectClaudeScene, measureClaudeText } from "../src/server/claude-models.js";
import { estimateAnthropicInputTokens } from "../src/server/host-quirks.js";
import { prepareCrossProtocolSearch } from "../src/server/web-search-fallback.js";

const config = { mysearch: { url: "http://127.0.0.1:1/mcp", authorization_env: "", tool_name: "search" },
  tavily: { url: "", authorization_env: "", tool_name: "tavily_search" } };

for (const depth of [10, 3000]) {
  const tree = '{"nested":'.repeat(depth) + '"leaf"' + '}'.repeat(depth);
  const schema = '{"type":"object","properties":{"tree":{"enum":[' + tree + ']}}}';
  const messages = Buffer.from('{"model":"fixture","max_tokens":64,"messages":[{"role":"user","content":"hello"}],"tools":[' +
    '{"type":"web_search_20250305","name":"web_search"},{"name":"lookup","input_schema":' + schema + '}]}');
  const responses = Buffer.from('{"model":"fixture","input":"hello","tools":[' +
    '{"type":"web_search"},{"type":"function","name":"lookup","parameters":' + schema + '}]}');
  it(`scene detection accepts tool schema data at depth ${depth}`, () => {
    expect(detectClaudeScene(messages, "fixture", 0)).toEqual({ scene: "web_search", text_bytes: 25 });
    expect(detectClaudeScene(messages, "fixture", 25).scene).toBe("long_context");
    expect(detectClaudeScene(messages, "haiku", 26).scene).toBe("background");
    expect(estimateAnthropicInputTokens(messages)).toBe(8);
  });
  for (const [from, body] of [["openai_responses", responses], ["anthropic_messages", messages]] as const) {
    it(`${from} search preparation accepts tool schema data at depth ${depth}`, () => {
      expect(prepareCrossProtocolSearch(body, from, "openai_chat", config).toString()).toContain(tree);
    });
  }
}

it("keeps text visit order and excludes structural keys, binary data and entire image nodes", () => {
  const visited: string[] = [];
  const value = ["first", { type: "text", role: "user", media_type: "text/plain", data: "ignored",
    text: "second", nested: [null, 42, { type: " IMAGE ", text: "ignored" }, { text: "third" }] }];
  expect(measureClaudeText(value, text => { visited.push(text); return text.length; })).toBe(16);
  expect(visited).toEqual(["first", "second", "third"]);
});

it("preserves grouped fractional token estimation before rounding", () => {
  const body = Buffer.from(JSON.stringify({ system: ["a", ["aaaaa", "a".repeat(29)]] }));
  expect(estimateAnthropicInputTokens(body)).toBe(11);
});

it("preserves all numeric literals while replacing search tools", () => {
  const body = Buffer.from('{"input":"search","max_output_tokens":64,"metadata":{"nonce":9007199254740993},' +
    '"tools":[{"type":"web_search","max_uses":1},{"type":"function","name":"lookup","parameters":{"enum":[1e400,1e-400,-0]}}]}');
  const output = prepareCrossProtocolSearch(body, "openai_responses", "openai_chat", config).toString();
  expect(output).toContain('"nonce":9007199254740993');
  expect(output).toContain('"enum":[1e400,1e-400,-0]');
  expect(output).toContain('"max_output_tokens":64');
});
