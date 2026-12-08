import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([false, true].flatMap(olderRecovery => [false, true].flatMap(validCipher =>
  [false, true].map(previousResponse => ({ olderRecovery, validCipher, previousResponse }))
)))("commits the newer successful binding after the older request (recovery=$olderRecovery, cipher=$validCipher, previous=$previousResponse)", async ({ olderRecovery, validCipher, previousResponse }) => {
  let olderArrived!: () => void;
  let newerArrived!: () => void;
  let releaseOlder!: () => void;
  let releaseNewer!: () => void;
  const olderReady = new Promise<void>(resolve => { olderArrived = resolve; });
  const newerReady = new Promise<void>(resolve => { newerArrived = resolve; });
  const olderGate = new Promise<void>(resolve => { releaseOlder = resolve; });
  const newerGate = new Promise<void>(resolve => { releaseNewer = resolve; });
  const syntheticEnvelope = Buffer.concat([Buffer.from([0x80]), Buffer.alloc(72)]).toString("base64url");
  const newerReasoning = { type: "reasoning", id: "rs_synthetic_new_b",
    encrypted_content: validCipher ? syntheticEnvelope : null,
    summary: [{ type: "summary_text", text: "Synthetic prior decision." }] };
  const sent: Array<{ target: string; stage: string; input: unknown[] }> = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body.toString());
    const target = String(req.headers["x-synthetic-target"]);
    sent.push({ target, stage: body.metadata.stage, input: body.input });
    if (body.metadata.stage === "older") {
      if (olderRecovery && body.input.some((item: { type?: string }) => item.type === "reasoning")) {
        writeJsonResponse(res, { error: { code: "invalid_encrypted_content" } }, 400);
        return;
      }
      olderArrived();
      await olderGate;
    }
    if (body.metadata.stage === "newer") {
      newerArrived();
      await newerGate;
    }
    if (body.metadata.stage === "follow") {
      writeJsonResponse(res, { error: { message: "Synthetic gateway failed before output." } }, 502);
    } else {
      writeJsonResponse(res, { id: `resp_${body.metadata.stage}`, status: "completed",
        output: body.metadata.stage === "newer" ? [newerReasoning] : [] });
    }
  });
  const app = await startApp(upstream.url, upstream.url, {
    primary_failover: { auto_schedule: false },
    profile_scopes: { codex: { active_profile_id: "a", profiles: ["a", "b"].map(id => ({
      id, name: id, config: { primary: { ...DEFAULT_CONFIG.primary, base_url: upstream.url,
        state_domain_id: `synthetic-domain-${id}`, extra_headers: { "x-synthetic-target": id } },
      compact: { ...DEFAULT_CONFIG.compact } }
    })) } }
  });
  const user = { type: "message", role: "user", content: "Synthetic overlapping turn." };
  const olderReasoning = { type: "reasoning", encrypted_content: "opaque-synthetic-a", summary: [] };
  const send = (profile: string, stage: string, input: unknown[]) => postJson(app.url, "/v1/responses", {
    model: "synthetic", store: false, input, metadata: { stage },
    ...(previousResponse && stage === "newer" ? { previous_response_id: "resp_seed" } : {})
  }, { "x-compactgate-session": "synthetic-generation-order", "x-compactgate-profile": profile });
  if (previousResponse) {
    const seed = await send("b", "seed", [user]);
    expect(seed.status).toBe(200);
    await seed.text();
    await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
  }
  const older = send("a", "older", olderRecovery ? [olderReasoning, user] : [user]);
  await olderReady;
  const newer = send("b", "newer", [user]);
  await newerReady;
  try {
    releaseOlder();
    const response = await older;
    expect(response.status).toBe(200);
    await response.text();
    await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  } finally {
    releaseOlder();
    releaseNewer();
  }
  const response = await newer;
  expect(response.status).toBe(200);
  expect((await response.json()).output).toEqual([newerReasoning]);
  await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  const follow = await send("b", "follow", [newerReasoning, user]);
  await follow.text();
  const log = await waitForLogEntry(app.url, row => row.request_id === follow.headers.get("x-compactgate-request-id"));
  expect.soft(log.provider_state_portability?.source_profile_id).toBe("b");
  expect.soft(log.provider_state_portability?.attempts.map(attempt => attempt.strategy)).toEqual(["original"]);
  expect(sent.filter(item => item.stage === "follow")).toEqual([
    { target: "b", stage: "follow", input: [newerReasoning, user] }
  ]);
});
