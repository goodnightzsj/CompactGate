import { describe, expect, it } from "vitest";
import { anthropicRequestToChat, anthropicRequestToResponses } from "../src/server/protocol-conversion.js";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const messages = [{ role: "user", content: "Use the fixture tool." }];
const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic answer." }] }];
const responseSuccess = { id: "resp_fixture", status: "completed", model: "fixture", output };
const chatSuccess = { id: "chatcmpl_fixture", model: "fixture", choices: [{ index: 0, message: { role: "assistant", content: "Synthetic answer." }, finish_reason: "stop" }] };

describe("Effort without an explicit thinking block", () => {
  it.each(["low", "medium", "high", "max"])("keeps standalone output_config.effort=%s on both OpenAI targets", effort => {
    const request = bytes({ model: "fixture", max_tokens: 100, messages, output_config: { effort } });
    const expected = effort === "max" ? "xhigh" : effort;
    expect.soft(JSON.parse(anthropicRequestToResponses(request).toString()).reasoning?.effort).toBe(expected);
    expect.soft(JSON.parse(anthropicRequestToChat(request).toString()).reasoning_effort).toBe(expected);
  });
  it("control: no effort means no injected preference; adaptive effort still translates", () => {
    expect(JSON.parse(anthropicRequestToResponses(bytes({ model: "fixture", max_tokens: 100, messages })).toString())).not.toHaveProperty("reasoning");
    expect(JSON.parse(anthropicRequestToResponses(bytes({ model: "fixture", max_tokens: 100, messages, thinking: { type: "adaptive" }, output_config: { effort: "low" } })).toString()).reasoning.effort).toBe("low");
  });
  it.each(["openai_responses", "openai_chat"])("HTTP standalone effort reaches %s", async protocol => {
    let sent: any;
    const upstream = await startUpstream(async (req, res) => {
      sent = JSON.parse((await captureBody(req)).toString());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(protocol === "openai_chat" ? chatSuccess : responseSuccess));
    });
    const app = await startApp(undefined, undefined, { claude: { primary: { base_url: upstream.url, api_key: "synthetic", upstream_protocol: protocol } } });
    const response = await postJson(app.url, "/anthropic/v1/messages", { model: "fixture", max_tokens: 100, messages, output_config: { effort: "low" } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Synthetic answer.");
    expect(protocol === "openai_chat" ? sent.reasoning_effort : sent.reasoning?.effort).toBe("low");
  });
});

it.each([undefined, "low", "max"])("keeps explicit thinking controls when output effort is %s", effort => {
  const request = { model: "fixture", max_tokens: 100, messages, output_config: { effort } };
  expect(JSON.parse(anthropicRequestToResponses(bytes({ ...request, thinking: { type: "disabled" } })).toString()))
    .not.toHaveProperty("reasoning");
  expect(JSON.parse(anthropicRequestToResponses(bytes({ ...request, thinking: { type: "enabled", budget_tokens: 2048 } })).toString()).reasoning.effort)
    .toBe("low");
});
