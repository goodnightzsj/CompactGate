import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const answer = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic answer." }] };
const tail = { type: "message", role: "user", content: "Continue using previous context." };

it.each([
  { shape: "omitted", request: {}, recoverable: true },
  { shape: "empty-array", request: { input: [] }, recoverable: true },
  { shape: "null", request: { input: null }, recoverable: false },
  { shape: "object", request: { input: {} }, recoverable: false },
  { shape: "number", request: { input: 42 }, recoverable: false },
  { shape: "remote-conversation", request: { conversation: "conv_remote" }, recoverable: false },
  { shape: "remote-conversation-object", request: { conversation: { id: "conv_remote" } }, recoverable: false }
])("checks complete instructions-only history with $shape input", async ({ request, recoverable }) => {
  const seen: Array<Record<string, unknown>> = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body.toString());
    seen.push(body);
    if (body.previous_response_id) writeJsonResponse(res, { error: { code: "previous_response_not_found" } }, 400);
    else writeJsonResponse(res, { id: body.metadata.stage === "seed" ? "resp_instructions" : "resp_follow",
      status: "completed", output: [answer] });
  });
  const app = await startApp(upstream.url, upstream.url, {
    primary_failover: { auto_schedule: false, state_recovery_retention_hours: 1 }
  });
  const headers = { "x-compactgate-session": "synthetic-instructions" };
  const seed = await postJson(app.url, "/v1/responses", { model: "synthetic", instructions: "Choose one synthetic region.",
    ...request, metadata: { stage: "seed" } }, headers);
  expect(seed.status).toBe(200);
  await seed.text();
  await waitForLogEntry(app.url, row => row.request_id === seed.headers.get("x-compactgate-request-id"));
  const follow = await postJson(app.url, "/v1/responses", { model: "synthetic", previous_response_id: "resp_instructions",
    input: [tail], metadata: { stage: "follow" } }, headers);
  const text = await follow.text();
  expect(follow.status, JSON.stringify({ text, seen })).toBe(recoverable ? 200 : 400);
  expect(seen).toHaveLength(recoverable ? 3 : 2);
  if (recoverable) {
    expect(seen.at(-1)?.input).toEqual([answer, tail]);
    expect(seen.at(-1)).not.toHaveProperty("instructions");
    expect(follow.headers.get("x-compactgate-context-fidelity")).toBe("exact");
  }
});
