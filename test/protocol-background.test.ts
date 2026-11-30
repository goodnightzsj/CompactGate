import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["openai_responses", "openai_chat", "anthropic_messages"] as const)("preserves foreground/background intent on %s", async upstream_protocol => {
  const seen: Array<Record<string, unknown>> = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse((await captureRequest(req)).body);
    seen.push(body);
    writeJsonResponse(res, upstream_protocol === "openai_chat" ? { choices: [{ index: 0,
      message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }
      : upstream_protocol === "anthropic_messages" ? { type: "message", content: [], stop_reason: "end_turn" }
      : { id: "resp_local", object: "response", status: body.background === true ? "queued" : "completed", output: [] });
  });
  const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol } });
  for (const background of [undefined, null, false, true]) {
    const before = seen.length;
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "hello", background });
    const native = upstream_protocol === "openai_responses";
    const rejected = background === true && !native;
    expect(response.status).toBe(rejected ? 422 : 200);
    expect(seen.length - before).toBe(rejected ? 0 : 1);
    const body = await response.json();
    if (rejected) expect(JSON.stringify(body)).toContain("background");
    else {
      expect(body.status).toBe(native && background ? "queued" : "completed");
      expect(seen.at(-1)?.background).toBe(native ? background : undefined);
    }
  }
});
