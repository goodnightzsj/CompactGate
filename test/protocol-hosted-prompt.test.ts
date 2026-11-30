import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["anthropic_messages", "openai_chat", "openai_responses"] as const)("keeps hosted reference semantics on %s", async upstream_protocol => {
  const seen: Array<Record<string, unknown>> = [];
  const upstream = await startUpstream(async (req, res) => {
    seen.push(JSON.parse((await captureRequest(req)).body));
    writeJsonResponse(res, upstream_protocol === "anthropic_messages" ? { type: "message", content: [] }
      : upstream_protocol === "openai_chat" ? { choices: [{ index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }] }
      : { id: "resp_fixture", object: "response", status: "completed", output: [] });
  });
  const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol } });
  const prompt = { id: "pmpt_synthetic", version: "1", variables: { language: "French" } };
  for (const [field, remote] of Object.entries({ prompt, conversation: { id: "conv_synthetic" } })) {
    for (const reference of [remote, null, undefined]) {
      const before = seen.length;
      const response = await postJson(app.url, "/v1/responses", { model: "fixture", input: "Continue.", [field]: reference });
      const native = upstream_protocol === "openai_responses";
      const rejected = reference != null && !native;
      expect(response.status).toBe(rejected ? 422 : 200);
      expect(seen.length - before).toBe(rejected ? 0 : 1);
      if (rejected) expect(await response.text()).toContain(field);
      else expect(seen.at(-1)?.[field]).toEqual(native ? reference : undefined);
    }
  }
});
