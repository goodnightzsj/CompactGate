import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["typed-reference", "untyped-reference", "conversation-string", "conversation-object", "conversation-null", "plain-text"])("does not use %s as stateless provider-health evidence", async kind => {
  const seen: string[] = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body.toString());
    if (body.metadata?.fixture_seed) {
      writeJsonResponse(res, { id: "resp_seed", status: "completed", output: [] });
      return;
    }
    const reasoning = body.input.find((item: Record<string, unknown>) => item.type === "reasoning");
    const strategy = reasoning ? Object.hasOwn(reasoning, "encrypted_content") ? "original" : "cpa" : "cross_domain";
    seen.push(strategy);
    writeJsonResponse(res, strategy === "cross_domain" ? { id: "resp_recovered", status: "completed", output: [] }
      : { error: { message: "Synthetic relay could not process state." } }, strategy === "cross_domain" ? 200 : 502);
  });
  const app = await startApp(upstream.url, upstream.url, { primary_failover: { auto_schedule: false } });
  const input = kind === "typed-reference" ? [{ type: "item_reference", id: "msg_stored" }]
    : kind === "untyped-reference" ? [{ id: "msg_stored" }] : [{ type: "message", role: "user", content: "Seed target health." }];
  const seed = await postJson(app.url, "/v1/responses", { model: "synthetic", input, metadata: { fixture_seed: true },
    ...(kind === "conversation-string" ? { conversation: "conv_synthetic" } : kind === "conversation-object"
      ? { conversation: { id: "conv_synthetic" } } : kind === "conversation-null" ? { conversation: null } : {}) },
    { "x-compactgate-session": "reference-health-seed" });
  expect(seed.status).toBe(200);
  await seed.text();
  await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
  const stateful = { model: "synthetic", store: false, input: [
    { type: "reasoning", id: "rs_fixture", encrypted_content: null, summary: [] },
    { type: "message", role: "user", content: "Continue." }
  ] };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await postJson(app.url, "/v1/responses", stateful, { "x-compactgate-session": "reference-health-unknown" });
    await response.text();
    await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  }
  expect(seen).toEqual(kind === "plain-text" || kind === "conversation-null"
    ? ["original", "original", "cpa", "cross_domain"] : ["original", "original"]);
});
