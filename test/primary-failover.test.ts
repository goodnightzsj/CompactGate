import { gzipSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import { CompactionBridgeStore } from "../src/server/compaction-bridge.js";
import { buildPrimaryOpenAiProxyPlan } from "../src/server/openai-proxy-plan.js";
import {
  candidateSignatures,
  codexPrimaryCandidates
} from "../src/server/primary-failover-candidates.js";
import {
  classifyPrimaryRouteResult,
  PrimaryFailoverState,
  primaryRouteRequestContextFromBody
} from "../src/server/primary-failover.js";
import type { PrimaryRouteRequestContext } from "../src/server/primary-failover.js";
import type {
  CompactGateConfig,
  PrimaryReasoningEffort,
  SavedConfigProfile
} from "../src/shared/types.js";
import { compactUpstreamBaseUrl, deriveCompactModel } from "../src/server/routing.js";

describe("PrimaryFailoverState", () => {
  it.each([
    { key: "sessionKey", ttl: 30 * 60_000 },
    { key: "compactionStateKey", ttl: 2 * 60 * 60_000 }
  ] as const)("refreshes its own $key after an unrelated concurrent success", ({ key, ttl }) => {
    const profile = pooledProfile("pool", "Pool", ["k1", "k2"]);
    if (!("primary" in profile.config)) throw new Error("Expected primary profile");
    profile.config.primary.key_strategy = "fill_first";
    const config = configWithCodexProfiles([profile]);
    const { state, advance } = createState();
    const context = { [key]: "same" };
    state.recordResult(selectAndReserve(state, config, context), 200);
    const old = selectAndReserve(state, config, context);
    const fast = selectAndReserve(state, config, { sessionKey: "unrelated" });
    expect(fast.candidateId).toBe(old.candidateId);
    state.recordResult(fast, 200);
    advance(1_000);
    state.recordResult(old, 200);
    advance(ttl - 500);
    expect(state.boundProfileId(context)).toBe(old.candidateId);
  });

  it.each(["sessionKey", "compactionStateKey"] as const)("keeps newer %s affinity after a stale success", key => {
    const profile = pooledProfile("pool", "Pool", ["k1", "k2"]);
    if (!("primary" in profile.config)) throw new Error("Expected primary profile");
    profile.config.primary.key_strategy = "fill_first";
    const config = configWithCodexProfiles([profile]);
    const { state, advance } = createState();
    const context = { [key]: "same" };
    const old = selectAndReserve(state, config, context);
    expect(old.keyId).toBe("k1");
    state.recordResult(selectAndReserve(state, config, {}), 429);
    const next = selectAndReserve(state, config, context);
    expect(next.keyId).toBe("k2");
    state.recordResult(next, 200);
    state.recordResult(old, { status: 200, errorSummary: null, responseId: "resp_old" });
    advance(61_000);
    expect(state.preview(config, context).keyId).toBe("k2");
    expect(state.preview(config, { previousResponseId: "resp_old" }).keyId).toBe("k1");
  });

  it("releases local results once without changing health or clearing quarantine", () => {
    const { state } = createState();
    const config = configWithCodexProfiles([pooledProfile("pool", "Pool", ["k1", "k2"])]);
    const failed = selectAndReserve(state, config, {});
    state.recordResult(failed, 401);
    config.primary_failover.auto_schedule = false;
    const local = selectAndReserve(state, config, {});
    expect(local.keyId).toBe("k1");
    state.recordResult(local, null);
    state.recordResult(local, 200);
    expect(state.preview(config).healthVersion).toBe(local.healthVersion);
    config.primary_failover.auto_schedule = true;
    expect(state.preview(config).keyId).toBe("k2");

    for (let index = 0; index < 25; index++) {
      const selected = selectAndReserve(state, config, {});
      expect(selected.keyId).toBe("k2");
      state.recordResult(selected, null);
      expect(state.preview(config).healthVersion).toBe(selected.healthVersion);
    }
  });

  it("settles a reservation once and rejects re-reserving it", () => {
    let roll = 0;
    const state = new PrimaryFailoverState({ now: () => 0, random: () => roll });
    const config = configWithCodexProfiles([pooledProfile("pool", "Pool", ["k1", "k2"])]);
    const first = selectAndReserve(state, config, { sessionKey: "same" });
    selectAndReserve(state, config, { sessionKey: "same" });
    selectAndReserve(state, config, { sessionKey: "same" });
    expect(() => state.reserveSelection(first, true)).toThrow(/already reserved/);
    state.recordResult(first, 200);
    roll = 0.999;
    expect(state.preview(config, { sessionKey: "new" }).keyId).toBe("k2");
    state.recordResult(first, 401, "late duplicate");
    expect(state.preview(config, { sessionKey: "new" }).keyId).toBe("k2");
    expect(state.preview(config, { sessionKey: "same" }).keyId).toBe("k1");
  });

  it("releases reservations across unrelated credential edits", () => {
    const a = codexProfile("a", "A", "http://127.0.0.1:9101/v1", "synthetic-a");
    const b = codexProfile("b", "B", "http://127.0.0.1:9102/v1", "synthetic-b");
    const config = configWithCodexProfiles([a, b]);
    const { state } = createState();
    if (!("primary" in b.config)) throw new Error("Expected primary profile");
    for (let index = 0; index < 25; index++) {
      const selected = selectAndReserve(state, config, { sessionKey: `request-${index}` });
      expect(selected.profileId).toBe("a");
      b.config.primary.api_key = `synthetic-b-${index}`;
      state.preview(config);
      state.recordResult(selected, 200);
    }
    expect(state.preview(config).profileId).toBe("a");
  });

  it("does not release new reservations when a replaced credential's old request finishes", () => {
    const profile = pooledProfile("pool", "Pool", ["k1", "k2"]);
    const config = configWithCodexProfiles([profile]);
    let roll = 0;
    const state = new PrimaryFailoverState({ now: () => 0, random: () => roll });
    const old = selectAndReserve(state, config, { sessionKey: "old" });
    if (!("primary" in profile.config)) throw new Error("Expected primary profile");
    profile.config.primary.api_keys![0].api_key = "synthetic-replacement";
    const current = selectAndReserve(state, config, { sessionKey: "current" });
    const other = selectAndReserve(state, config, { sessionKey: "current" });
    expect(current.keyId).toBe("k1");
    expect(other.keyId).toBe("k1");
    roll = 0.999;
    expect(state.preview(config, { sessionKey: "new" }).keyId).toBe("k2");
    state.recordResult(old, 200);
    expect(state.preview(config, { sessionKey: "new" }).keyId).toBe("k2");
    state.recordResult(current, 200);
    state.recordResult(other, 200);
    roll = 0;
    expect(state.preview(config, { sessionKey: "new" }).keyId).toBe("k1");
  });

  it("changes candidate signatures when protocol or transport settings change", () => {
    const base = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "https://api.example.test/v1")
    ]);
    const changed = cloneConfig(base);
    const profile = changed.profile_scopes?.codex?.profiles?.[0];
    if (!profile || !("primary" in profile.config)) {
      throw new Error("Expected Codex profile primary config.");
    }
    profile.config.primary.upstream_protocol = "openai_chat";
    profile.config.primary.extra_headers = { "x-route": "changed" };
    profile.config.primary.proxy_url = "http://127.0.0.1:8080";

    expect(candidateSignatures(codexPrimaryCandidates(changed))).not.toEqual(
      candidateSignatures(codexPrimaryCandidates(base))
    );
  });

  it("applies the selected Codex profile reasoning effort to Responses plans", () => {
    const config = configWithCodexProfiles([
      codexProfile(
        "codex-reasoning",
        "Codex reasoning",
        "http://127.0.0.1:9101/v1",
        DEFAULT_CONFIG.primary.api_key,
        "xhigh"
      )
    ]);
    const state = new PrimaryFailoverState({ random: () => 0 });
    const plan = buildPrimaryOpenAiProxyPlan({
      config,
      url: new URL("http://compactgate.local/v1/responses"),
      headers: { "content-type": "application/json" },
      rawBody: Buffer.from(JSON.stringify({
        model: "gpt-5.6-sol",
        input: "redacted",
        reasoning: { summary: "auto" }
      })),
      endpoint: "/responses",
      compactionBridge: new CompactionBridgeStore(),
      primaryFailover: state
    });

    expect(plan.primarySelection?.profileId).toBe("codex-reasoning");
    expect(JSON.parse(plan.upstreamBody.toString("utf8"))).toMatchObject({
      reasoning: { summary: "auto", effort: "xhigh" }
    });
  });

  // The host is only final here: a profile or scene can swap in another
  // `base_url`, so the body rewrite has to resolve against the plan's upstream.
  it("applies host body quirks against the routed upstream, not the ingress", () => {
    const input = [
      { type: "message", role: "assistant", id: "msg_02e22a5d85dec6d5006aa7a6be80d881", content: [] },
      { type: "reasoning", id: "rs_02e22a5d85dec6d5006aa7a89906d48196841", encrypted_content: "gAAAAAB" }
    ];
    const buildPlan = (baseUrl: string) => buildPrimaryOpenAiProxyPlan({
      config: configWithCodexProfiles([codexProfile("codex-quirk", "Quirk", baseUrl)]),
      url: new URL("http://compactgate.local/v1/responses"),
      headers: { "content-type": "application/json" },
      rawBody: Buffer.from(JSON.stringify({ model: "gpt-5.6-sol", store: false, input })),
      endpoint: "/responses",
      compactionBridge: new CompactionBridgeStore(),
      primaryFailover: new PrimaryFailoverState({ random: () => 0 })
    });

    const stripped = JSON.parse(buildPlan("https://agentrouter.org/v1").upstreamBody.toString("utf8"));
    expect(stripped.input.every((item: Record<string, unknown>) => !("id" in item))).toBe(true);
    // Only the id goes; reasoning state is what the next turn actually replays.
    expect(stripped.input[1].encrypted_content).toBe("gAAAAAB");

    const kept = JSON.parse(buildPlan("https://anyrouter.top/v1").upstreamBody.toString("utf8"));
    expect(kept.input[0].id).toBe("msg_02e22a5d85dec6d5006aa7a6be80d881");
  });

  it("preserves known opaque split compaction for the native primary", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    config.compact.upstream_mode = "split";
    const state = new PrimaryFailoverState({ random: () => 0 });
    const bridge = new CompactionBridgeStore();
    const sourceModel = "gpt-5.5";
    const encryptedContent = "KNOWN_WITHOUT_FALLBACK";
    bridge.storeCompactResponse(Buffer.from(JSON.stringify({
      output: [{ type: "compaction", encrypted_content: encryptedContent }]
    })), {
      scope: {
        compactUpstream: compactUpstreamBaseUrl(config),
        sourceModel,
        targetModel: deriveCompactModel(sourceModel, config)
      }
    });
    const rawBody = Buffer.from(JSON.stringify({
      model: sourceModel,
      input: [{ type: "compaction", encrypted_content: encryptedContent }]
    }));

    const plan = buildPrimaryOpenAiProxyPlan({
      config,
      url: new URL("http://compactgate.local/v1/responses"),
      headers: { "content-type": "application/json" },
      rawBody,
      endpoint: "/responses",
      compactionBridge: bridge,
      primaryFailover: state
    });
    expect(plan.upstreamBody).toEqual(rawBody);
  });

  it("resets empty-stream failure counts after a successful primary stream", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState();

    recordRequests(state, config, 10, 200, "OpenAI stream closed before response.completed.");
    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");

    state.recordResult(selectAndReserve(state, config, { model: "gpt-5.5" }), 200, null);
    recordRequests(state, config, 10, 200, "OpenAI stream closed before response.completed.");
    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");

    state.recordResult(
      selectAndReserve(state, config, { model: "gpt-5.5" }),
      200,
      "OpenAI stream closed before response.completed."
    );
    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-b");
  });

  it("invalidates affinities and in-flight selections when the last candidate disappears", () => {
    const { state } = createState();
    const config = configWithCodexProfiles([codexProfile("a", "A", "http://a.invalid/v1")]);
    config.primary_failover.auto_schedule = true;
    const old = selectAndReserve(state, config, { sessionKey: "earlier" });
    expect(state.boundProfileId({ sessionKey: "earlier" })).toBe("a");
    const empty = configWithCodexProfiles([]);
    const cleared = state.preview(empty);
    expect(cleared).toMatchObject({ candidateId: null, generation: old.generation + 1 });
    expect(state.boundProfileId({ sessionKey: "earlier" })).toBeNull();
    expect(state.preview(empty).generation).toBe(cleared.generation);
    const fresh = selectAndReserve(state, config, { sessionKey: "current" });
    state.recordResult(old, { status: 200, errorSummary: null, responseId: "old-response" });
    state.recordResult(old, 403);
    expect(state.boundProfileId({ previousResponseId: "old-response" })).toBeNull();
    state.recordResult(fresh, { status: 200, errorSummary: null, responseId: "fresh-response" });
    expect(state.boundProfileId({ previousResponseId: "fresh-response" })).toBe("a");
  });

  it("discards a verdict earned before the profile was disabled and re-enabled", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState();
    const selection = selectAndReserve(state, config, { model: "gpt-5.5" });
    expect(selection.profileId).toBe("codex-a");

    // A drops out, then returns. Removal used to skip the generation bump on the
    // reasoning that a missing health record makes `recordResult` no-op, and the
    // return was not a *change* either, because `signatures` had forgotten the id.
    const withoutA = configWithCodexProfiles(
      [codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")],
      "codex-b"
    );
    state.preview(withoutA, { model: "gpt-5.5" });
    state.preview(config, { model: "gpt-5.5" });

    state.recordResult(selection, 403, "Upstream returned HTTP 403: insufficient balance.");

    // The stale 403 must not quarantine the rebuilt record, so A still wins.
    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("quarantines a credential on its first auth or balance failure", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState();

    // One 403 is a self-describing verdict: A cools for 30 minutes at once —
    // an 11-failure window burned eleven doomed requests per dead credential.
    state.recordResult(
      selectAndReserve(state, config, { model: "gpt-5.5" }),
      403,
      "Upstream returned HTTP 403: insufficient balance."
    );

    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-b");

    state.recordResult(
      selectAndReserve(state, config, { model: "gpt-5.5" }),
      401,
      "Upstream returned HTTP 401: invalid token."
    );

    // Both are quarantined now; the fallback prefers A because it started
    // cooling first and so unblocks sooner.
    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("keeps the active profile when automatic scheduling is disabled", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    config.primary_failover.auto_schedule = false;
    const { state } = createState();

    recordRequests(
      state,
      config,
      12,
      403,
      "Upstream returned HTTP 403: insufficient balance."
    );

    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("resets primary health when the effective profile credential changes", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1", "bad-key"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1", "fallback-key")
    ]);
    const { state } = createState();

    recordRequests(state, config, 1, 401, "Upstream returned HTTP 401: invalid token.");
    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-b");

    const rotatedConfig = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1", "good-key"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1", "fallback-key")
    ]);

    expect(state.preview(rotatedConfig, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("resets primary health when a profile reasoning effort changes", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1", "key-a", "xhigh"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1", "key-b", "low")
    ]);
    const { state } = createState();

    recordModelRequests(
      state,
      config,
      "gpt-5.5",
      11,
      400,
      "Upstream returned HTTP 400: model gpt-5.5 is unsupported for xhigh reasoning."
    );
    const before = state.preview(config, { model: "gpt-5.5" });
    expect(before.profileId).toBe("codex-b");

    const updatedConfig = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1", "key-a", "low"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1", "key-b", "low")
    ]);

    const after = state.preview(updatedConfig, { model: "gpt-5.5" });
    expect(after.profileId).toBe("codex-a");
    expect(after.generation).toBe(before.generation + 1);
  });

  it("ignores completions recorded against a stale primary generation", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1", "key-a", "xhigh")
    ]);
    const state = new PrimaryFailoverState({ random: () => 0 });
    const oldSelection = selectAndReserve(state, config, { model: "gpt-5.5" });
    const updatedConfig = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1", "key-a", "low")
    ]);
    const currentSelection = selectAndReserve(state, updatedConfig, { model: "gpt-5.5" });

    expect(currentSelection.generation).toBe(oldSelection.generation + 1);

    state.recordResult(oldSelection, {
      status: 200,
      errorSummary: null,
      responseId: "resp-stale"
    });
    expect(state.boundProfileId({ previousResponseId: "resp-stale" })).toBeNull();

    state.recordResult(currentSelection, {
      status: 200,
      errorSummary: null,
      responseId: "resp-current"
    });
    expect(state.boundProfileId({ previousResponseId: "resp-current" })).toBe("codex-a");
  });

  it("preserves primary health when only the active profile rotates", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1", "bad-key"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1", "fallback-key")
    ]);
    const { state } = createState();

    recordRequests(state, config, 1, 401, "Upstream returned HTTP 401: invalid token.");
    const quarantined = state.preview(config, { model: "gpt-5.5" });
    expect(quarantined.profileId).toBe("codex-b");

    const rotatedConfig = cloneConfig(config);
    if (!rotatedConfig.profile_scopes?.codex) {
      throw new Error("Expected Codex profile scope.");
    }
    rotatedConfig.profile_scopes.codex.active_profile_id = "codex-b";

    const rotated = state.preview(rotatedConfig, { model: "gpt-5.5" });
    expect(rotated.profileId).toBe("codex-b");
    expect(rotated.generation).toBe(quarantined.generation);
  });

  it("starts from the active profile and then falls forward through saved order", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1"),
      codexProfile("codex-c", "Codex C", "http://127.0.0.1:9103/v1")
    ], "codex-b");
    const { state } = createState();

    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-b");
    recordRequests(state, config, 1, 403, "Upstream returned HTTP 403: insufficient balance.");

    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-c");
  });

  it("honors Retry-After for rate limits and returns after cooldown expires", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const clock = createState(1_000);

    // Every 429 cools the credential for retry-after — no failure window first.
    clock.state.recordResult(
      selectAndReserve(clock.state, config, { model: "gpt-5.5" }),
      {
        status: 429,
        errorSummary: "Upstream returned HTTP 429: rate limit exceeded.",
        responseHeaders: { "retry-after": "2" }
      }
    );

    expect(clock.state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-b");
    clock.advance(2_100);
    expect(clock.state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("ignores malformed Retry-After delay values for rate-limit cooldowns", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const clock = createState(1_000);

    clock.state.recordResult(
      selectAndReserve(clock.state, config, { model: "gpt-5.5" }),
      {
        status: 429,
        errorSummary: "Upstream returned HTTP 429: rate limit exceeded.",
        responseHeaders: { "retry-after": "1e6" }
      }
    );

    expect(clock.state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-b");
    clock.advance(60_100);
    expect(clock.state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("disables an incompatible model without poisoning the whole profile", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState();

    recordModelRequests(
      state,
      config,
      "gpt-missing",
      10,
      404,
      "Upstream returned HTTP 404: model gpt-missing not found."
    );
    expect(state.preview(config, { model: "gpt-missing" }).profileId).toBe("codex-a");

    state.recordResult(
      selectAndReserve(state, config, { model: "gpt-missing" }),
      404,
      "Upstream returned HTTP 404: model gpt-missing not found."
    );

    expect(state.preview(config, { model: "gpt-missing" }).profileId).toBe("codex-b");
    expect(state.preview(config, { model: "gpt-available" }).profileId).toBe("codex-a");
  });

  it.each([
    ["unsupported_parameter", "temperature", "Unsupported parameter: temperature is not supported with this model.", false],
    ["unsupported_parameter", null, "Unsupported model parameter.", false],
    ["invalid_request_error", "tools", "This model is unavailable for the requested tool.", false],
    ["", null, "Unsupported parameter: temperature is not supported with this model.", false],
    ["", null, "Model parameter is unsupported.", false],
    ["", null, "Unsupported model parameter: temperature.", false],
    ["", null, "Unsupported model arguments", false],
    ["", null, "Unknown model option", false],
    ["", null, "Unsupported model field: temperature.", false],
    ["", null, "Unknown model features.", false],
    ["", null, "Unsupported model type.", false],
    ["", null, "Unknown model setting", false],
    ["", null, "Unknown model output_format", false],
    ["invalid_request_error", "tools", "Unsupported model gpt-missing", false],
    ["unsupported_parameter", "model", "Unsupported model gpt-missing", false],
    ["", null, "Unsupported model for this endpoint.", true],
    ["", null, "Unknown model `gpt-missing`.", true],
    ["", null, "Unsupported model gpt-missing", true],
    ["invalid_request_error", "model", "Unsupported model vendor/gpt-missing:free", true],
    ["", null, "Unknown model gpt-missing.", true],
    ["model_not_found", "model", "This selection is not in the catalog.", true],
    ["", null, "The model `gpt-missing` does not exist or you do not have access to it.", true]
  ] as const)("keeps only confirmed model errors on the model cooldown: %s %s %s", (code, param, message, modelFailure) => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "A", "http://127.0.0.1:9101/v1"), codexProfile("codex-b", "B", "http://127.0.0.1:9102/v1")
    ]);
    const { state, advance } = createState();
    const result = { status: 400, errorSummary: `Upstream returned HTTP 400: ${message}`,
      ...(code ? { responseBody: Buffer.from(JSON.stringify({ error: { code, param, message } })) } : {}) };
    expect(classifyPrimaryRouteResult(result)).toBe(modelFailure ? "model_incompatible" : "request_shape");
    for (let i = 0; i < 11; i++) state.recordResult(selectAndReserve(state, config, { model: "gpt-missing" }), result);
    advance(60 * 60_000);
    expect(state.preview(config, { model: "gpt-missing", sessionKey: "other-session" }).profileId).toBe(modelFailure ? "codex-b" : "codex-a");
    expect(state.preview(config, { model: "gpt-available", sessionKey: "available-model" }).profileId).toBe("codex-a");
  });

  it("compares ambiguous unquoted names to the model sent by the selected profile", () => {
    const profile = codexProfile("codex-a", "A", "http://127.0.0.1:9101/v1");
    if (!("primary" in profile.config)) throw new Error("Expected Codex profile");
    profile.config.primary.model_override = "opus";
    const config = configWithCodexProfiles([profile, codexProfile("codex-b", "B", "http://127.0.0.1:9102/v1")]);
    const { state } = createState();
    recordModelRequests(state, config, "client-alias", 11, 400, "Unsupported model setting");
    expect(state.preview(config, { model: "client-alias" }).profileId).toBe("codex-a");
    recordModelRequests(state, config, "client-alias", 11, 400, "Unsupported model opus.");
    expect(state.preview(config, { model: "client-alias" }).profileId).toBe("codex-b");
  });

  it("never disables on 429 — repeated quotas cool, then the key is reused", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const clock = createState(1_000);

    // Three separate 429s with Retry-After: 2s each. Each one cools A for 2s
    // and B absorbs the next — nobody is *disabled*, so when A's cooldown
    // expires the very next request lands back on it.
    for (let index = 0; index < 3; index += 1) {
      clock.state.recordResult(
        selectAndReserve(clock.state, config, { model: "gpt-5.5" }),
        {
          status: 429,
          errorSummary: "Upstream returned HTTP 429: rate limit exceeded.",
          responseHeaders: { "retry-after": "2" }
        }
      );
      clock.advance(2_001);
      expect(clock.state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
      clock.state.recordResult(selectAndReserve(clock.state, config, { model: "gpt-5.5" }), 200, null);
    }
  });

  it("lets a spread pool's fourth key win the weighted pick", () => {
    // The top-K draw used to be capped at three, so a pool sharing one order
    // starved every key past the third. With the window widened, five siblings
    // are all in the draw and each wins its share of the rolls.
    const config = configWithCodexProfiles([
      pooledProfile("codex-a", "A", ["k0", "k1", "k2", "k3", "k4"])
    ]);
    const hits = new Map<string, number>();
    for (let index = 0; index < 5_000; index += 1) {
      // A fresh state per draw keeps all five keys identical; the roll walks
      // evenly across [0, 1) — note the winning band for the last key is the
      // top roll, so the sweep has to reach (total-1, total), not just the
      // integer steps.
      const state = new PrimaryFailoverState({ random: () => (index % 101) / 101 });
      const selection = state.preview(config, { model: "gpt-5.5" });
      hits.set(selection.keyId ?? "", (hits.get(selection.keyId ?? "") ?? 0) + 1);
    }

    expect(hits.get("k4") ?? 0).toBeGreaterThan(0);
    expect(hits.get("k3") ?? 0).toBeGreaterThan(0);
  });

  it("never lets jitter beat a real cooldown deadline", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState();
    // A is quarantined for the 30 minute deadline; B for the 60s fallback. The
    // 2s jitter must never flip that order, or flood-back would hammer a key
    // that is still cooling.
    recordRequests(state, config, 1, 401, "Upstream returned HTTP 401: invalid token.");
    recordRequests(state, config, 1, 429, "Upstream returned HTTP 429: slow down.");

    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-b");
  });

  it("ignores request-shape errors for profile health", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState();

    state.recordResult(
      selectAndReserve(state, config, { model: "gpt-5.5" }),
      400,
      "Upstream returned HTTP 400: input is required."
    );

    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("keeps session traffic sticky while the profile remains healthy", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const clock = createState(1_000);

    recordRateLimitFailures(clock.state, config);

    const selection = selectAndReserve(clock.state, config, {
      model: "gpt-5.5",
      sessionKey: "session-one"
    });
    expect(selection.profileId).toBe("codex-b");
    clock.state.recordResult(selection, 200, null);
    clock.advance(2_100);

    expect(clock.state.preview(config, {
      model: "gpt-5.5",
      sessionKey: "session-one"
    }).profileId).toBe("codex-b");
    expect(clock.state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("sticks previous_response_id to the profile that produced the response id", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const clock = createState(1_000);

    recordRateLimitFailures(clock.state, config);

    const selection = selectAndReserve(clock.state, config, { model: "gpt-5.5" });
    expect(selection.profileId).toBe("codex-b");
    clock.state.recordResult(selection, {
      status: 200,
      errorSummary: null,
      responseBody: Buffer.from(JSON.stringify({ id: "resp-123" })),
      responseHeaders: { "content-type": "application/json" }
    });
    clock.advance(2_100);

    expect(clock.state.preview(config, {
      model: "gpt-5.5",
      previousResponseId: "resp-123"
    }).profileId).toBe("codex-b");
    expect(clock.state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("sticks gzip encoded response ids to the profile that produced them", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const clock = createState(1_000);

    recordRateLimitFailures(clock.state, config);

    const selection = selectAndReserve(clock.state, config, { model: "gpt-5.5" });
    expect(selection.profileId).toBe("codex-b");
    clock.state.recordResult(selection, {
      status: 200,
      errorSummary: null,
      responseBody: gzipSync(Buffer.from(JSON.stringify({ id: "resp-gzip-produced" }))),
      responseHeaders: {
        "content-type": "application/json",
        "content-encoding": "gzip"
      }
    });
    clock.advance(2_100);

    expect(clock.state.preview(config, {
      model: "gpt-5.5",
      previousResponseId: "resp-gzip-produced"
    }).profileId).toBe("codex-b");
    expect(clock.state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("sticks compaction state to the primary profile that successfully handled it", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const clock = createState(1_000);
    const compactionContext = {
      model: "gpt-5.5",
      compactionStateKey: "sha256:opaque-compact-state"
    };

    recordRateLimitFailures(clock.state, config);

    const selection = selectAndReserve(clock.state, config, compactionContext);
    expect(selection.profileId).toBe("codex-b");
    clock.state.recordResult(selection, 200, null);
    clock.advance(2_100);

    expect(clock.state.preview(config, compactionContext).profileId).toBe("codex-b");
    expect(clock.state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("bounds sticky state by evicting the oldest session and continuation entries", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const clock = createState(1_000, { maxStickyEntries: 2 });

    recordRateLimitFailures(clock.state, config);

    for (const sessionKey of ["session-0", "session-1", "session-2"]) {
      const selection = selectAndReserve(clock.state, config, { model: "gpt-5.5", sessionKey });
      expect(selection.profileId).toBe("codex-b");
      clock.state.recordResult(selection, 200, null);
    }

    clock.advance(2_100);
    expect(clock.state.preview(config, { model: "gpt-5.5", sessionKey: "session-0" }).profileId)
      .toBe("codex-a");
    expect(clock.state.preview(config, { model: "gpt-5.5", sessionKey: "session-1" }).profileId)
      .toBe("codex-b");
    expect(clock.state.preview(config, { model: "gpt-5.5", sessionKey: "session-2" }).profileId)
      .toBe("codex-b");

    const continuationClock = createState(1_000, { maxStickyEntries: 2 });
    recordRateLimitFailures(continuationClock.state, config);

    for (const responseId of ["resp-0", "resp-1", "resp-2"]) {
      const selection = selectAndReserve(continuationClock.state, config, { model: "gpt-5.5" });
      expect(selection.profileId).toBe("codex-b");
      continuationClock.state.recordResult(selection, {
        status: 200,
        errorSummary: null,
        responseId
      });
    }

    continuationClock.advance(2_100);
    expect(continuationClock.state.preview(config, {
      model: "gpt-5.5",
      previousResponseId: "resp-0"
    }).profileId).toBe("codex-a");
    expect(continuationClock.state.preview(config, {
      model: "gpt-5.5",
      previousResponseId: "resp-1"
    }).profileId).toBe("codex-b");
    expect(continuationClock.state.preview(config, {
      model: "gpt-5.5",
      previousResponseId: "resp-2"
    }).profileId).toBe("codex-b");

    const compactionClock = createState(1_000, { maxStickyEntries: 2 });
    recordRateLimitFailures(compactionClock.state, config);

    for (const compactionStateKey of ["sha256:state-0", "sha256:state-1", "sha256:state-2"]) {
      const selection = selectAndReserve(compactionClock.state, config, { model: "gpt-5.5", compactionStateKey });
      expect(selection.profileId).toBe("codex-b");
      compactionClock.state.recordResult(selection, 200, null);
    }

    compactionClock.advance(2_100);
    expect(compactionClock.state.preview(config, {
      model: "gpt-5.5",
      compactionStateKey: "sha256:state-0"
    }).profileId).toBe("codex-a");
    expect(compactionClock.state.preview(config, {
      model: "gpt-5.5",
      compactionStateKey: "sha256:state-1"
    }).profileId).toBe("codex-b");
    expect(compactionClock.state.preview(config, {
      model: "gpt-5.5",
      compactionStateKey: "sha256:state-2"
    }).profileId).toBe("codex-b");
  });

  it("bounds model cooldown state by evicting the oldest incompatible models", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState(1_000, { maxModelCooldownEntries: 2 });

    recordRequests(state, config, 1, 403, "Upstream returned HTTP 403: insufficient balance.");

    for (const model of ["missing-0", "missing-1", "missing-2"]) {
      for (let index = 0; index < 11; index += 1) {
        const selection = selectAndReserve(state, config, { model });
        expect(selection.profileId).toBe("codex-b");
        state.recordResult(
          selection,
          404,
          `Upstream returned HTTP 404: model ${model} not found.`
        );
      }
    }

    expect(state.preview(config, { model: "missing-0" }).profileId).toBe("codex-b");
    expect(state.preview(config, { model: "missing-1" }).profileId).toBe("codex-a");
    expect(state.preview(config, { model: "missing-2" }).profileId).toBe("codex-a");
  });

  it("prefers the profile that unblocks soonest when every candidate is blocked", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState();

    // A is quarantined for 30 minutes on its first bad credential response.
    recordRequests(state, config, 1, 401, "Upstream returned HTTP 401: invalid token.");
    // B is rate limited for the minute of the fallback backoff (no Retry-After).
    recordRequests(state, config, 1, 429, "Upstream returned HTTP 429: slow down.");

    // Both are ineligible now, so the fallback ordering decides. A's health score
    // is higher (it is the active profile, order 0), but it stays blocked for
    // half an hour while B recovers almost immediately.
    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-b");
  });

  it("does not let a success from before a manual switch reclaim the session", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState();
    const context = { sessionKey: "same-session" };
    const old = selectAndReserve(state, config, context);
    expect(old.profileId).toBe("codex-a");
    state.forceNextProfileSelection(config, "codex-b");
    const next = selectAndReserve(state, config, context);
    state.recordResult(next, 200, null);
    state.recordResult(old, 200, null);
    expect(state.preview(config, context).profileId).toBe("codex-b");
  });

  it("lifts a quarantine and a model cooldown once the profile succeeds again", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState();

    recordRequests(state, config, 1, 403, "Upstream returned HTTP 403: insufficient balance.");
    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-b");

    // The operator tops the account up and applies profile A, which forces one
    // request onto it. That request succeeds, which is proof it works again.
    state.forceNextProfileSelection(config, "codex-a");
    const forced = selectAndReserve(state, config, { model: "gpt-5.5" });
    expect(forced.profileId).toBe("codex-a");
    state.recordResult(forced, 200, null);

    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("lifts only the succeeding model's cooldown, not every model's", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState();

    recordModelRequests(state, config, "gone-1", 11, 404, "Upstream returned HTTP 404: model gone-1 not found.");
    recordModelRequests(state, config, "gone-2", 11, 404, "Upstream returned HTTP 404: model gone-2 not found.");
    expect(state.preview(config, { model: "gone-1" }).profileId).toBe("codex-b");
    expect(state.preview(config, { model: "gone-2" }).profileId).toBe("codex-b");

    state.forceNextProfileSelection(config, "codex-a");
    const forced = selectAndReserve(state, config, { model: "gone-1" });
    state.recordResult(forced, 200, null);

    expect(state.preview(config, { model: "gone-1" }).profileId).toBe("codex-a");
    expect(state.preview(config, { model: "gone-2" }).profileId).toBe("codex-b");
  });
});

describe("PrimaryFailoverState.snapshot", () => {
  it("reports healthy pooled candidates without creating or mutating state", () => {
    const config = configWithCodexProfiles([pooledProfile("pool", "Pool", ["k1", "k2"])]);
    const { state } = createState(1_000);
    const snapshot = state.snapshot(config);

    expect(snapshot.mode).toBe("auto");
    expect(snapshot.auto_schedule).toBe(true);
    expect(snapshot.forced_profile_id).toBeNull();
    expect(snapshot.forced_profile_name).toBeNull();
    expect(snapshot.candidates).toHaveLength(2);
    expect(snapshot.candidates[0]).toMatchObject({
      candidate_id: "pool#k1",
      profile_id: "pool",
      profile_name: "Pool",
      key_id: "k1",
      active: true,
      rotation_opt_out: false,
      state: "healthy",
      in_flight: 0,
      sticky_sessions: 0,
      successes: 0,
      failures: 0,
      auth_failures: 0,
      quota_failures: 0,
      transient_failures: 0,
      rate_limit_failures: 0,
      empty_stream_failures: 0,
      cooldown_until: null,
      quarantine_until: null,
      rate_limit_until: null,
      sticky_only_until: null,
      last_result_at: null,
      last_first_token_ms: null,
      model_cooldowns: []
    });
    expect(state.snapshot(config)).toEqual(snapshot);
  });

  it("reports auth quarantine deadlines and clears them once elapsed", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state, advance } = createState(1_000);
    const first = selectAndReserve(state, config, { model: "gpt-5.5" });
    expect(first.profileId).toBe("codex-a");
    state.recordResult(first, 401, "Upstream returned HTTP 401: invalid token.");

    let candidate = state.snapshot(config).candidates.find((item) => item.profile_id === "codex-a")!;
    expect(candidate.state).toBe("quarantined");
    expect(candidate.failures).toBe(1);
    expect(candidate.auth_failures).toBe(1);
    expect(candidate.last_result_at).toBe(new Date(1_000).toISOString());
    expect(candidate.quarantine_until).toBe(new Date(1_000 + 30 * 60 * 1000).toISOString());

    advance(30 * 60 * 1000);
    candidate = state.snapshot(config).candidates.find((item) => item.profile_id === "codex-a")!;
    expect(candidate.state).toBe("healthy");
    expect(candidate.quarantine_until).toBeNull();
  });

  it("tracks rate-limit cooldowns, the sticky-only zone and live sticky sessions", () => {
    const profile = codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1");
    if (!("primary" in profile.config)) throw new Error("Expected Codex profile primary config.");
    profile.config.primary.sticky_reserve_seconds = 60;
    const config = configWithCodexProfiles([profile]);
    const { state, advance } = createState(1_000);
    const selection = selectAndReserve(state, config, { model: "gpt-5.5", sessionKey: "session-1" });
    state.recordResult(selection, {
      status: 429,
      errorSummary: "Upstream returned HTTP 429: rate limit exceeded.",
      responseHeaders: { "retry-after": "2" }
    });

    let candidate = state.snapshot(config).candidates[0];
    expect(candidate.state).toBe("rate_limited");
    expect(candidate.sticky_sessions).toBe(1);
    expect(candidate.rate_limit_failures).toBe(1);
    expect(candidate.rate_limit_until).toBe(new Date(1_000 + 2_000).toISOString());
    expect(candidate.sticky_only_until).toBe(new Date(1_000 + 2_000 + 60_000).toISOString());

    advance(2_000);
    candidate = state.snapshot(config).candidates[0];
    expect(candidate.state).toBe("sticky_only");
    expect(candidate.rate_limit_until).toBeNull();
    expect(candidate.sticky_only_until).not.toBeNull();

    advance(60_000);
    candidate = state.snapshot(config).candidates[0];
    expect(candidate.state).toBe("healthy");
    expect(candidate.sticky_only_until).toBeNull();
    expect(candidate.sticky_sessions).toBe(1);
  });

  it("reports model cooldowns and fixed, forced, or rotation-opt-out modes", () => {
    const profile = codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1");
    const config = configWithCodexProfiles([profile]);
    const { state } = createState(1_000);
    recordModelRequests(state, config, "gone-model", 11, 404, "Upstream returned HTTP 404: model gone-model not found.");

    const snapshot = state.snapshot(config);
    expect(snapshot.candidates[0].model_cooldowns).toEqual([{
      model: "gone-model",
      until: new Date(1_000 + 12 * 60 * 60 * 1000).toISOString(),
      reason: "Upstream returned HTTP 404: model gone-model not found."
    }]);

    const fixed = cloneConfig(config);
    fixed.primary_failover.auto_schedule = false;
    expect(state.snapshot(fixed).mode).toBe("fixed");

    const optedOut = codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1");
    if (!("primary" in optedOut.config)) throw new Error("Expected Codex profile primary config.");
    optedOut.config.primary.rotation_opt_out = true;
    const twoProfiles = configWithCodexProfiles([profile, optedOut], "codex-b");
    expect(state.snapshot(twoProfiles).mode).toBe("fixed");

    state.forceNextProfileSelection(twoProfiles, "codex-b");
    const pinned = state.snapshot(twoProfiles);
    expect(pinned.mode).toBe("pinned");
    expect(pinned.forced_profile_id).toBe("codex-b");
    expect(pinned.forced_profile_name).toBe("Codex B");
    // Reading the snapshot twice must not consume the one-shot force.
    expect(state.snapshot(twoProfiles).forced_profile_id).toBe("codex-b");
    expect(state.preview(twoProfiles, { model: "gpt-5.5" }).profileId).toBe("codex-b");
  });
});

describe("PrimaryFailoverState.forceNextProfileSelection", () => {
  it("reports whether the profile is a candidate and clears a pending force", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState(1_000);

    expect(state.clearForcedProfileSelection()).toBe(false);
    expect(state.forceNextProfileSelection(config, "missing")).toBe(false);
    expect(state.snapshot(config).forced_profile_id).toBeNull();

    expect(state.forceNextProfileSelection(config, "codex-b")).toBe(true);
    expect(state.snapshot(config)).toMatchObject({
      mode: "pinned",
      forced_profile_id: "codex-b",
      forced_profile_name: "Codex B"
    });

    const before = state.preview(config, { model: "gpt-5.5" });
    expect(before.profileId).toBe("codex-b");
    // Preview does not consume the force; reserveSelection does.
    expect(state.clearForcedProfileSelection()).toBe(true);
    expect(state.snapshot(config)).toMatchObject({
      mode: "auto",
      forced_profile_id: null,
      forced_profile_name: null
    });
    expect(state.clearForcedProfileSelection()).toBe(false);
    expect(state.preview(config, { model: "gpt-5.5" }).generation).toBe(before.generation);
    expect(state.preview(config, { model: "gpt-5.5" }).profileId).toBe("codex-a");
  });

  it("forces the profile's first candidate and rejects non-candidate profiles", () => {
    const pooled = pooledProfile("pool", "Pool", ["k1", "k2"]);
    const config = configWithCodexProfiles([
      pooled,
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);

    const { state } = createState(1_000);
    expect(state.forceNextProfileSelection(config, "pool")).toBe(true);
    expect(state.snapshot(config)).toMatchObject({
      mode: "pinned",
      forced_profile_id: "pool",
      forced_profile_name: "Pool"
    });
    const forced = selectAndReserve(state, config, { model: "gpt-5.5" });
    expect(forced.profileId).toBe("pool");
    expect(forced.keyId).toBe("k1");
    expect(state.snapshot(config).forced_profile_id).toBeNull();

    const noPrimary = codexProfile("codex-c", "Codex C", "http://127.0.0.1:9103/v1");
    delete (noPrimary.config as { primary?: unknown }).primary;
    const withoutC = configWithCodexProfiles([pooled, noPrimary]);
    expect(state.forceNextProfileSelection(withoutC, "codex-c")).toBe(false);
    expect(state.snapshot(withoutC).mode).toBe("auto");
  });
});

describe("PrimaryFailoverState.schedulingEvents", () => {
  it("records force, cancel, consumption and resets newest-first with resolved names", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state, advance } = createState(1_000);
    state.forceNextProfileSelection(config, "codex-b");
    advance(1_000);
    state.clearForcedProfileSelection();
    advance(1_000);
    state.forceNextProfileSelection(config, "codex-b");
    advance(1_000);
    const forced = selectAndReserve(state, config, { model: "gpt-5.5", sessionKey: "s1" });
    expect(forced.profileId).toBe("codex-b");
    advance(1_000);
    expect(state.resetCandidate(config, "codex-b", "health")).toEqual({
      health_reset: true,
      stickiness_cleared: 0
    });
    advance(1_000);
    expect(state.resetCandidate(config, "codex-b", "stickiness")).toEqual({
      health_reset: false,
      stickiness_cleared: 1
    });

    const events = state.schedulingEvents(config);
    expect(events.map((event) => ({
      at: event.at,
      kind: event.kind,
      profile: event.profile_name,
      target: event.target_label,
      scope: event.reset_scope,
      health: event.health_reset,
      sticky: event.stickiness_cleared
    }))).toEqual([
      {
        at: new Date(6_000).toISOString(),
        kind: "candidate_reset",
        profile: "Codex B",
        target: "Codex B",
        scope: "stickiness",
        health: false,
        sticky: 1
      },
      {
        at: new Date(5_000).toISOString(),
        kind: "candidate_reset",
        profile: "Codex B",
        target: "Codex B",
        scope: "health",
        health: true,
        sticky: 0
      },
      {
        at: new Date(4_000).toISOString(),
        kind: "force_consumed",
        profile: "Codex B",
        target: "Codex B",
        scope: null,
        health: null,
        sticky: null
      },
      {
        at: new Date(3_000).toISOString(),
        kind: "force_set",
        profile: "Codex B",
        target: null,
        scope: null,
        health: null,
        sticky: null
      },
      {
        at: new Date(2_000).toISOString(),
        kind: "force_cancelled",
        profile: "Codex B",
        target: null,
        scope: null,
        health: null,
        sticky: null
      },
      {
        at: new Date(1_000).toISOString(),
        kind: "force_set",
        profile: "Codex B",
        target: null,
        scope: null,
        health: null,
        sticky: null
      }
    ]);

    // Reading snapshots must not append or consume events.
    state.snapshot(config);
    expect(state.schedulingEvents(config)).toHaveLength(events.length);
  });

  it("records state transitions only when the derived state changes", () => {
    const config = configWithCodexProfiles([codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1")]);
    const { state } = createState(1_000);
    recordRequests(state, config, 1, 401, "Upstream returned HTTP 401: invalid token.");
    recordRequests(state, config, 1, 200, null);
    const transitions = state.schedulingEvents(config).filter((event) => event.kind === "state_changed");
    expect(transitions.map((event) => ({
      profile: event.profile_name,
      target: event.target_label,
      from: event.from_state,
      to: event.to_state,
      reason: event.reason
    }))).toEqual([
      { profile: "Codex A", target: "Codex A", from: "quarantined", to: "healthy", reason: "success" },
      { profile: "Codex A", target: "Codex A", from: "healthy", to: "quarantined", reason: "auth" }
    ]);

    recordRequests(state, config, 1, 200, null);
    expect(state.schedulingEvents(config).filter((event) => event.kind === "state_changed")).toHaveLength(2);
  });
});

describe("PrimaryFailoverState.resetCandidate", () => {
  it("clears health evidence in place while keeping sticky pins and in-flight load", () => {
    const config = configWithCodexProfiles([codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1")]);
    const { state } = createState(1_000);
    recordModelRequests(state, config, "gone-model", 11, 404, "Upstream returned HTTP 404: model gone-model not found.");
    const failed = selectAndReserve(state, config, { model: "gpt-5.5", sessionKey: "session-1" });
    state.recordResult(failed, 401, "Upstream returned HTTP 401: invalid token.");

    let snapshot = state.snapshot(config);
    expect(snapshot.candidates[0]).toMatchObject({
      state: "quarantined",
      failures: 12,
      auth_failures: 1,
      sticky_sessions: 1
    });
    expect(snapshot.candidates[0].model_cooldowns).toHaveLength(1);

    const pending = selectAndReserve(state, config, { model: "gpt-5.5" });
    expect(state.snapshot(config).candidates[0].in_flight).toBe(1);

    expect(state.resetCandidate(config, "codex-a", "health")).toEqual({
      health_reset: true,
      stickiness_cleared: 0
    });
    snapshot = state.snapshot(config);
    expect(snapshot.candidates[0]).toMatchObject({
      state: "healthy",
      successes: 0,
      failures: 0,
      auth_failures: 0,
      quota_failures: 0,
      transient_failures: 0,
      rate_limit_failures: 0,
      empty_stream_failures: 0,
      quarantine_until: null,
      cooldown_until: null,
      rate_limit_until: null,
      sticky_only_until: null,
      last_result_at: null,
      last_first_token_ms: null,
      sticky_sessions: 1,
      in_flight: 1,
      model_cooldowns: []
    });

    state.recordResult(pending, 200, null);
    snapshot = state.snapshot(config);
    expect(snapshot.candidates[0]).toMatchObject({
      state: "healthy",
      successes: 1,
      failures: 0,
      in_flight: 0
    });
  });

  it("clears only the selected candidate's sticky pins and reports the count", () => {
    const config = configWithCodexProfiles([
      codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1"),
      codexProfile("codex-b", "Codex B", "http://127.0.0.1:9102/v1")
    ]);
    const { state } = createState(1_000);
    state.forceNextProfileSelection(config, "codex-b");
    const b = selectAndReserve(state, config, { model: "gpt-5.5", sessionKey: "session-b" });
    expect(b.profileId).toBe("codex-b");
    state.recordResult(b, 200, null);
    state.recordResult(selectAndReserve(state, config, { model: "gpt-5.5", sessionKey: "session-a1" }), 200, null);
    state.recordResult(selectAndReserve(state, config, { model: "gpt-5.5", sessionKey: "session-a2" }), 200, null);

    let snapshot = state.snapshot(config);
    expect(snapshot.candidates.find((item) => item.profile_id === "codex-a")?.sticky_sessions).toBe(2);
    expect(snapshot.candidates.find((item) => item.profile_id === "codex-b")?.sticky_sessions).toBe(1);

    expect(state.resetCandidate(config, "codex-a", "stickiness")).toEqual({
      health_reset: false,
      stickiness_cleared: 2
    });
    snapshot = state.snapshot(config);
    expect(snapshot.candidates.find((item) => item.profile_id === "codex-a")).toMatchObject({
      sticky_sessions: 0,
      successes: 2,
      state: "healthy"
    });
    expect(snapshot.candidates.find((item) => item.profile_id === "codex-b")?.sticky_sessions).toBe(1);
  });

  it("returns null for candidates outside the current scheduling set", () => {
    const config = configWithCodexProfiles([codexProfile("codex-a", "Codex A", "http://127.0.0.1:9101/v1")]);
    const { state } = createState(1_000);
    expect(state.resetCandidate(config, "missing", "health")).toBeNull();
    expect(state.resetCandidate(config, "missing", "stickiness")).toBeNull();
    expect(state.resetCandidate(config, "codex-a", "health")).toEqual({
      health_reset: false,
      stickiness_cleared: 0
    });
  });
});

describe("primary route result classification", () => {
  it.each([
    [401, "invalid token", "auth"],
    [403, "insufficient balance", "quota"],
    [429, "rate limit", "rate_limit"],
    [502, "upstream failed", "transient"],
    [502, "Client disconnected before upstream response completed.", "client_cancel"],
    [200, null, "success"]
  ] as const)("does not let usage override HTTP %s classification", (status, errorSummary, expected) => {
    expect(classifyPrimaryRouteResult({
      status, errorSummary,
      usage: {
        inputTokens: 10, outputTokens: 3, totalTokens: 13,
        cachedInputTokens: null, cachedOutputTokens: null, cacheReadInputTokens: null,
        cacheCreationInputTokens: null, reasoningTokens: null
      }
    })).toBe(expected);
  });

  it("separates quota, auth, rate-limit, model, request-shape, and client-cancel failures", () => {
    expect(classifyPrimaryRouteResult({
      status: 403,
      errorSummary: "Upstream returned HTTP 403: insufficient balance."
    })).toBe("quota");
    expect(classifyPrimaryRouteResult({
      status: 401,
      errorSummary: "Upstream returned HTTP 401: invalid token."
    })).toBe("auth");
    expect(classifyPrimaryRouteResult({
      status: 429,
      errorSummary: "Upstream returned HTTP 429: rate limit."
    })).toBe("rate_limit");
    expect(classifyPrimaryRouteResult({
      status: 200,
      errorSummary: "OpenAI stream response was not text/event-stream."
    })).toBe("transient");
    expect(classifyPrimaryRouteResult({
      status: 404,
      errorSummary: "Upstream returned HTTP 404: model gpt-x not found."
    })).toBe("model_incompatible");
    expect(classifyPrimaryRouteResult({
      status: 422,
      errorSummary: "Upstream returned HTTP 422: invalid request body."
    })).toBe("request_shape");
    expect(classifyPrimaryRouteResult({
      status: 502,
      errorSummary: "Client disconnected before upstream response completed."
    })).toBe("client_cancel");
    expect(classifyPrimaryRouteResult({
      status: 200,
      errorSummary: "OpenAI stream ended with response.failed.",
      usage: {
        inputTokens: 10,
        outputTokens: 3,
        cachedInputTokens: null,
        cachedOutputTokens: null,
        cacheReadInputTokens: null,
        cacheCreationInputTokens: null,
        reasoningTokens: null,
        totalTokens: 13
      }
    })).toBe("transient");
  });
});

describe("primaryRouteRequestContextFromBody", () => {
  it("extracts model, previous response id, and session key from body and headers", () => {
    const context = primaryRouteRequestContextFromBody(
      Buffer.from(JSON.stringify({
        model: "gpt-5.5",
        previous_response_id: "resp-old",
        input: [
          { type: "compaction", encrypted_content: "OPAQUE_REMOTE_STATE" },
          { type: "message", role: "user" }
        ],
        metadata: { session_hash: "body-session" }
      })),
      { "x-session-id": "header-session" },
      "/responses"
    );

    expect(context).toEqual({
      endpoint: "/responses",
      model: "gpt-5.5",
      previousResponseId: "resp-old",
      sessionKey: "body-session",
      compactionStateKey: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
    });
    expect(context.compactionStateKey).not.toContain("OPAQUE_REMOTE_STATE");
  });

  it("extracts sticky context from gzip encoded primary request bodies", () => {
    const context = primaryRouteRequestContextFromBody(
      gzipSync(Buffer.from(JSON.stringify({
        model: "gpt-5.5",
        previous_response_id: "resp-gzip-old",
        input: [
          { type: "compaction", encrypted_content: "OPAQUE_GZIP_STATE" },
          { type: "message", role: "user" }
        ],
        metadata: { session_hash: "gzip-body-session" }
      }))),
      { "x-session-id": "gzip-header-session" },
      "/responses"
    );

    expect(context).toEqual({
      endpoint: "/responses",
      model: "gpt-5.5",
      previousResponseId: "resp-gzip-old",
      sessionKey: "gzip-body-session",
      compactionStateKey: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
    });
    expect(context.compactionStateKey).not.toContain("OPAQUE_GZIP_STATE");
  });

  it("prefers Codex client metadata and supports zstd request bodies", () => {
    const context = primaryRouteRequestContextFromBody(
      zstdCompressSync(Buffer.from(JSON.stringify({
        model: "gpt-5.6",
        client_metadata: {
          thread_id: "codex-thread",
          session_id: "codex-session"
        }
      }))),
      {
        "thread-id": "header-thread",
        "session-id": "header-session"
      },
      "/responses"
    );

    expect(context).toMatchObject({
      model: "gpt-5.6",
      sessionKey: "codex-thread"
    });
  });

  it("uses Codex thread-id and session-id compatibility headers", () => {
    expect(primaryRouteRequestContextFromBody(
      Buffer.from(JSON.stringify({ model: "gpt-5.6" })),
      { "thread-id": "header-thread", "session-id": "header-session" }
    ).sessionKey).toBe("header-thread");
  });
});

function selectAndReserve(
  state: PrimaryFailoverState,
  config: CompactGateConfig,
  context: PrimaryRouteRequestContext
) {
  const selection = state.preview(config, context);
  state.reserveSelection(selection, config.primary_failover.auto_schedule);
  return selection;
}

function createState(
  startNow = 0,
  options: { maxStickyEntries?: number; maxModelCooldownEntries?: number } = {}
): {
  state: PrimaryFailoverState;
  advance: (ms: number) => void;
} {
  let now = startNow;
  return {
    state: new PrimaryFailoverState({
      now: () => now,
      random: () => 0,
      ...options
    }),
    advance: (ms: number) => {
      now += ms;
    }
  };
}

function recordRequests(
  state: PrimaryFailoverState,
  config: CompactGateConfig,
  count: number,
  status: number,
  errorSummary: string | null
): void {
  for (let index = 0; index < count; index += 1) {
    state.recordResult(selectAndReserve(state, config, { model: "gpt-5.5" }), status, errorSummary);
  }
}

function recordModelRequests(
  state: PrimaryFailoverState,
  config: CompactGateConfig,
  model: string,
  count: number,
  status: number,
  errorSummary: string | null
): void {
  for (let index = 0; index < count; index += 1) {
    state.recordResult(selectAndReserve(state, config, { model }), status, errorSummary);
  }
}

function recordRateLimitFailures(
  state: PrimaryFailoverState,
  config: CompactGateConfig,
  count = 1
): void {
  for (let index = 0; index < count; index += 1) {
    state.recordResult(
      selectAndReserve(state, config, { model: "gpt-5.5" }),
      {
        status: 429,
        errorSummary: "Upstream returned HTTP 429: rate limit exceeded.",
        responseHeaders: { "retry-after": "2" }
      }
    );
  }
}

function pooledProfile(id: string, name: string, keyIds: string[]): SavedConfigProfile {
  const profile = codexProfile(id, name, "http://127.0.0.1:9101/v1");
  if (!("primary" in profile.config)) {
    throw new Error("Expected Codex profile primary config.");
  }
  profile.config.primary.key_strategy = "spread";
  profile.config.primary.api_keys = keyIds.map((keyId) => ({
    id: keyId,
    label: "",
    api_key: `sk-${keyId}`,
    enabled: true
  }));
  return profile;
}

function configWithCodexProfiles(
  profiles: SavedConfigProfile[],
  activeProfileId = profiles[0]?.id ?? null
): CompactGateConfig {
  return {
    ...cloneConfig(DEFAULT_CONFIG),
    profile_scopes: {
      codex: {
        profiles,
        active_profile_id: activeProfileId
      },
      claude: {
        profiles: [],
        active_profile_id: null
      }
    }
  };
}

function codexProfile(
  id: string,
  name: string,
  primaryBaseUrl: string,
  primaryApiKey = DEFAULT_CONFIG.primary.api_key,
  reasoningEffort: PrimaryReasoningEffort = DEFAULT_CONFIG.primary.reasoning_effort
): SavedConfigProfile {
  return {
    id,
    name,
    created_at: "2026-06-06T00:00:00.000Z",
    updated_at: "2026-06-06T00:00:00.000Z",
    config: {
      primary: {
        ...DEFAULT_CONFIG.primary,
        base_url: primaryBaseUrl,
        api_key: primaryApiKey,
        reasoning_effort: reasoningEffort
      },
      compact: { ...DEFAULT_CONFIG.compact }
    }
  };
}

function cloneConfig(config: CompactGateConfig): CompactGateConfig {
  return JSON.parse(JSON.stringify(config)) as CompactGateConfig;
}
