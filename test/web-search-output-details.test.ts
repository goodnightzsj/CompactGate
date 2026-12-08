import { expect, it } from "vitest";
import { normalizeUsageRecord } from "../src/server/usage-record.js";
import { encodeSearchResponse, readRetriedSearchUsage } from "../src/server/web-search-wire.js";

const aliases = [
  { name: "output details", fields: (n: number) => ({ output_tokens_details: { reasoning_tokens: n, cached_tokens: n } }) },
  { name: "completion thinking", fields: (n: number) => ({ completion_tokens_details: { thinking_tokens: n, cached_tokens: n } }) },
  { name: "output camel case", fields: (n: number) => ({ outputTokensDetails: { reasoningTokens: n, cachedTokens: n } }) },
  { name: "completion camel case", fields: (n: number) => ({ completionTokensDetails: { thinkingTokens: n, cachedTokens: n } }) },
  ...["reasoning_output_tokens", "reasoning_tokens", "reasoningTokens", "thinking_tokens", "thinkingTokens", "thoughtsTokenCount", "thoughtTokens"]
    .map(name => ({ name, fields: (n: number) => ({ [name]: n, completion_cache_hit_tokens: n, cached_output_tokens: n }) }))
];

for (const client of ["openai_responses", "anthropic_messages"] as const) for (const known of [null, 0, 2]) {
  it.each(aliases)(`${client} retains measured output details through retry padding (known=${known}): $name`, ({ fields }) => {
    const initial = { input_tokens: 100, output_tokens: 5, ...(known !== null ? fields(known) : {}) };
    const padding = { input_tokens: 0, output_tokens: 0, ...fields(0) };
    const frames = [
      { type: "response.created", response: { usage: initial } },
      { type: "response.failed", response: { usage: padding } }
    ];
    const usage = readRetriedSearchUsage({ status: 200, responseHeaders: { "content-type": "text/event-stream" },
      responseBody: Buffer.from(frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")),
      responseBodyTruncated: false, firstTokenMs: null, errorSummary: "Synthetic retry", streamSummary: null, clientDisconnectPhase: "none" });
    const source = client === "openai_responses" ? { status: "completed", output: [] } : { content: [], stop_reason: "end_turn" };
    const output = JSON.parse(encodeSearchResponse(source, client, client, false, [usage, usage]).body.toString()).usage;
    expect(normalizeUsageRecord(output)).toMatchObject({ inputTokens: 200, outputTokens: 10, totalTokens: 210,
      reasoningTokens: known === null ? null : known * 2, cachedOutputTokens: known === null ? null : known * 2 });
    expect(output.output_tokens_details?.[client === "openai_responses" ? "reasoning_tokens" : "thinking_tokens"])
      .toBe(known === null ? undefined : known * 2);
    expect(output.output_tokens_details?.cached_tokens).toBe(known === null ? undefined : known * 2);
  });
}

it("preserves unrelated output extensions alongside ignored padding", () => {
  const frames = [{ type: "response.created", response: { usage: { input_tokens: 100, output_tokens: 5 } } },
    { type: "response.failed", response: { usage: { input_tokens: 0, output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0, cached_tokens: 0, accepted_prediction_tokens: 2 },
      server_tool_use: { web_search_requests: 1 }, cache_creation: { ephemeral_5m_input_tokens: 0, vendor_requests: 2 } } } }];
  const usage = readRetriedSearchUsage({ status: 200, responseHeaders: { "content-type": "text/event-stream" },
    responseBody: Buffer.from(frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")),
    responseBodyTruncated: false, firstTokenMs: null, errorSummary: "Synthetic retry", streamSummary: null, clientDisconnectPhase: "none" });
  const output = JSON.parse(encodeSearchResponse({ status: "completed", output: [] }, "openai_responses",
    "openai_responses", false, [usage, usage]).body.toString()).usage;
  expect(output).toMatchObject({ total_tokens: 210, output_tokens_details: { accepted_prediction_tokens: 4 },
    server_tool_use: { web_search_requests: 2 }, cache_creation: { vendor_requests: 4 } });
  expect(output.cache_creation.ephemeral_5m_input_tokens).toBeUndefined();
  expect(normalizeUsageRecord(output)).toMatchObject({ reasoningTokens: null, cachedOutputTokens: null });
});

for (const candidateField of ["candidatesTokenCount", "candidate_tokens"]) {
  it.each(["application/json", "text/event-stream"])(`retains output cache after retry normalization of ${candidateField} in %s`, contentType => {
    const sourceUsage = { input_tokens: 100, [candidateField]: 5, thoughtsTokenCount: 2, cache_read_output_tokens: 3 };
    const body = contentType === "application/json" ? JSON.stringify({ usage: sourceUsage })
      : `data: ${JSON.stringify({ type: "response.failed", response: { usage: sourceUsage } })}\n\n`;
    const usage = readRetriedSearchUsage({ status: 400, responseHeaders: { "content-type": contentType }, responseBody: Buffer.from(body),
      responseBodyTruncated: false, firstTokenMs: null, errorSummary: "Synthetic retry", streamSummary: null, clientDisconnectPhase: "none" });
    for (const client of ["openai_responses", "anthropic_messages"] as const) {
      const source = client === "openai_responses" ? { status: "completed", output: [] } : { content: [], stop_reason: "end_turn" };
      const output = JSON.parse(encodeSearchResponse(source, client, client, false, [usage, usage]).body.toString()).usage;
      expect(normalizeUsageRecord(output)).toMatchObject({ inputTokens: 200, outputTokens: 20, totalTokens: 220,
        reasoningTokens: 4, cachedOutputTokens: 6, additiveCachedOutputTokens: false });
    }
  });
}
