import { describe, expect, it } from "vitest";
import {
  decodeCompactGateCompactionSummary,
  encodeCompactGateCompactionSummary
} from "../src/server/protocol-conversion.js";
import {
  CompactionBridgeStore,
  synthesizeAssistantMessage,
  UnresolvedCompactionStateError
} from "../src/server/compaction-bridge.js";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { PrimaryFailoverState } from "../src/server/primary-failover.js";
import { buildPrimaryOpenAiProxyPlan } from "../src/server/openai-proxy-plan.js";

describe("compaction continuity matrix", () => {
  it("never treats retained output messages as a summary of opaque compaction", () => {
    const store = new CompactionBridgeStore();
    const scope = { compactUpstream: "https://compact.example", sourceModel: "a", targetModel: "b" };
    const compaction = { type: "compaction", encrypted_content: "opaque-provider-state" };
    store.storeCompactResponse(Buffer.from(JSON.stringify({ output: [
      { type: "message", role: "user", content: "A retained prompt is not the previous conversation." },
      { type: "message", role: "assistant", content: "An adjacent answer is not proof of summarized history." }, compaction
    ] })), { scope });
    const body = Buffer.from(JSON.stringify({ input: [compaction] }));
    expect(store.rewritePrimaryBody(body, scope)).toEqual({ body, replacedCompactionCount: 0, remainingCompactionCount: 1 });
  });

  it.each([
    ["same session", "session-a", "gpt-5.5"],
    ["model switch", "session-a", "gpt-5.6"],
    ["fork", "session-a-fork", "gpt-5.5"],
    ["resume", "session-resume", "gpt-5.5"],
    ["restart", "session-restart", "gpt-5.5"]
  ])("preserves signed state for %s", (_scenario, session, model) => {
    const summary = `summary for ${session}`;
    const state = encodeCompactGateCompactionSummary(summary);
    const rewritten = new CompactionBridgeStore().rewritePrimaryBody(
      Buffer.from(JSON.stringify({
        model,
        metadata: { session_id: session },
        input: [{ type: "compaction", encrypted_content: state }]
      })),
      {
        compactUpstream: "http://compact.example",
        sourceModel: model,
        targetModel: model
      },
      {
        includeStandardFallbacks: false,
        includeSyntheticFallbacks: false,
        allowReadableFallback: false
      }
    );

    expect(rewritten.remainingCompactionCount).toBe(0);
    expect(JSON.parse(rewritten.body.toString("utf8")).input).toEqual([{
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: summary }]
    }]);
    expect(decodeCompactGateCompactionSummary(state)).toBe(summary);
  });

  // The readable fallback replays its text to the model as the conversation's
  // recovered memory, so an opaque provider state reaching it is silent
  // corruption rather than an error. `looksLikeEncodedBlob` only rejects blobs of
  // 80 characters or more, so anything shorter has to be turned away by the
  // structure test — which means `-` and `_`, the base64url alphabet's two
  // non-alphanumeric members, must not count as prose punctuation.
  it.each([
    ["compact JWS", Buffer.from('{"alg":"HS256"}').toString("base64url") + ".c3ludGhldGlj.c2lnbmF0dXJl"],
    ["base64url with a dash", "eyJhIjoxfQ-abcdefghijklmnop_qrst"],
    ["base64url with underscores", "AAAA-BBBB_CCCC-DDDD_EEEE-FFFF"],
    ["hyphens only", "aGVsbG8-d29ybGQ-dGhpcy1pcw"]
  ])("refuses to replay an opaque state as a summary: %s", (_case, encrypted) => {
    expect(synthesizeAssistantMessage(encrypted)).toBeNull();
  });

  it.each([
    ["dotted name", "project.module.saved_deployment_profile"],
    ["english prose", "Refactored the parser: split tokenizer from the AST walker."],
    ["chinese prose", "用户要求把密钥池的轮换修好，并补了一个回归测试。"],
    ["hyphenated prose", "Fixed the retry loop - the deadline is now shared."]
  ])("still replays a real summary: %s", (_case, summary) => {
    expect(synthesizeAssistantMessage(summary)).toEqual({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: summary }]
    });
  });

  const prose = "The parser now handles empty inputs and the next step is to verify that all scheduled tasks still complete after restart";
  const encoded = Buffer.from("a synthetic opaque payload for transport ".repeat(3)).toString("base64");
  const jose = Buffer.from('{"alg":"HS256"}').toString("base64url") + ".c3ludGhldGlj.c2lnbmF0dXJl";
  const fixtures = [
    { name: "unpunctuated prose", state: prose, summary: prose },
    { name: "signed explicit summary", state: encodeCompactGateCompactionSummary(encoded), summary: encoded },
    ...[["unbroken encoding", encoded], ["wrapped encoding", encoded.match(/.{1,48}/g)!.join("\r\n")],
      ["space-separated encoding", encoded.match(/.{1,8}/g)!.join(" ")], ["folded JOSE", jose.replace(".", ".\n")],
      ["ambiguous lowercase blocks", "abcdefghijkl mnopqrstuv wxzyabcd ".repeat(4).trim()]]
      .map(([name, state]) => ({ name, state, summary: null }))
  ];
  it.each(fixtures.flatMap(fixture => (["openai_responses", "openai_chat", "anthropic_messages"] as const)
    .map(protocol => ({ ...fixture, protocol }))))("bridges $name through $protocol only when readable", ({ state, summary, protocol }) => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.primary.upstream_protocol = protocol;
    const input = [{ type: "compaction", encrypted_content: state }, { type: "message", role: "user", content: "Continue" }];
    const plan = () => buildPrimaryOpenAiProxyPlan({ config, endpoint: "/responses", url: new URL("http://fixture.invalid/v1/responses"),
      headers: {}, rawBody: Buffer.from(JSON.stringify({ model: "synthetic", input })),
      compactionBridge: new CompactionBridgeStore(), primaryFailover: new PrimaryFailoverState() });
    if (summary === null && protocol !== "openai_responses") {
      expect(plan).toThrow(UnresolvedCompactionStateError);
    } else {
      const result = plan();
      const { input: actual } = JSON.parse((result.responsesRequestBody ?? result.upstreamBody).toString());
      expect(actual).toEqual(summary === null ? input : [{ type: "message", role: "assistant",
        content: [{ type: "output_text", text: summary }] }, input[1]]);
      expect(result.recoveredContextFidelity).toBe(summary === null ? undefined : "summary");
    }
  });
});
