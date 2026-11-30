import { describe, expect, it } from "vitest";
import { anthropicRequestToChat, anthropicRequestToResponses, responsesRequestToAnthropic } from "../src/server/protocol-conversion.js";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const anthropicRequest = (tier: string | undefined) => ({
  model: "synthetic", max_tokens: 100, messages: [{ role: "user", content: "Synthetic request" }],
  ...(tier === undefined ? {} : { service_tier: tier })
});
const responseRequest = (tier: string | undefined) => ({
  model: "synthetic", input: "Synthetic request", ...(tier === undefined ? {} : { service_tier: tier })
});
const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Synthetic answer" }] }];
const tiers = [undefined, "auto", "standard_only"];

describe("Service-tier semantics", () => {
  it.each(["priority", "flex", "scale", "unknown"])("rejects an unrepresentable Responses tier %s before dispatch", async tier => {
    let calls = 0;
    const upstream = await startUpstream(async (_req, res) => { calls++; res.end("unexpected"); });
    const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" } });
    const response = await postJson(app.url, "/v1/responses", responseRequest(tier));
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("service_tier");
    expect(calls).toBe(0);
  });
  it("rejects unknown Anthropic tiers and preserves explicit null as omission", () => {
    for (const convert of [anthropicRequestToResponses, anthropicRequestToChat]) {
      expect(() => convert(bytes(anthropicRequest("unknown")))).toThrow("service_tier");
      expect(JSON.parse(convert(bytes({ ...anthropicRequest(undefined), service_tier: null })).toString())).not.toHaveProperty("service_tier");
    }
    expect(JSON.parse(responsesRequestToAnthropic(bytes({ ...responseRequest(undefined), service_tier: null })).toString())).not.toHaveProperty("service_tier");
  });
  it.each(["responses", "chat"].flatMap(target => tiers.map(tier => ({ target, tier }))))(
    "direct Messages->$target tier=$tier preserves standard-only selection", ({ target, tier }) => {
      const body = JSON.parse((target === "responses" ? anthropicRequestToResponses : anthropicRequestToChat)(bytes(anthropicRequest(tier))).toString());
      expect(body.service_tier ?? "auto").toBe(tier === "standard_only" ? "default" : "auto");
    }
  );
  it.each([undefined, "auto", "default"])("direct Responses->Messages tier=%s preserves standard selection", tier => {
    const body = JSON.parse(responsesRequestToAnthropic(bytes(responseRequest(tier))).toString());
    expect(body.service_tier ?? "auto").toBe(tier === "default" ? "standard_only" : "auto");
  });

  it.each(["openai_responses", "openai_chat"].flatMap(target => tiers.map(tier => ({ target, tier }))))(
    "HTTP Messages->$target tier=$tier sends a supported enum", async ({ target, tier }) => {
      let sent: Record<string, unknown> | undefined;
      const upstream = await startUpstream(async (req, res) => {
        sent = JSON.parse((await captureBody(req)).toString());
        const valid = sent!.service_tier === undefined || ["auto", "default", "flex", "scale", "priority", "fast", "ultrafast"].includes(String(sent!.service_tier));
        res.writeHead(valid ? 200 : 400, { "content-type": "application/json" });
        res.end(JSON.stringify(!valid ? { error: { type: "invalid_request_error", code: "invalid_value", message: "Synthetic strict upstream rejects unsupported service_tier", param: "service_tier" } }
          : target === "openai_responses" ? { id: "resp_synthetic", status: "completed", model: "synthetic", output }
            : { id: "chatcmpl_synthetic", model: "synthetic", choices: [{ index: 0, message: { role: "assistant", content: "Synthetic answer" }, finish_reason: "stop" }] }));
      });
      const app = await startApp(undefined, undefined, { claude: { primary: {
        base_url: upstream.url, api_key: "synthetic", upstream_protocol: target as "openai_responses" | "openai_chat"
      } } });
      const response = await postJson(app.url, "/anthropic/v1/messages", anthropicRequest(tier));
      const body = await response.text();
      expect.soft(sent?.service_tier ?? "auto").toBe(tier === "standard_only" ? "default" : "auto");
      expect.soft(response.status).toBe(200);
      expect.soft(body).toContain("Synthetic answer");
    }
  );
  it.each([undefined, "auto", "default"])("HTTP Responses->Messages tier=%s retains the effective capacity selection", async tier => {
    let sent: Record<string, unknown> | undefined;
    const upstream = await startUpstream(async (req, res) => {
      sent = JSON.parse((await captureBody(req)).toString());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_synthetic", type: "message", role: "assistant", model: "synthetic", content: [{ type: "text", text: "Synthetic answer" }], stop_reason: "end_turn" }));
    });
    const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "anthropic_messages" } });
    const response = await postJson(app.url, "/v1/responses", responseRequest(tier));
    expect(await response.text()).toContain("Synthetic answer");
    expect(response.status).toBe(200);
    expect(sent?.service_tier ?? "auto").toBe(tier === "default" ? "standard_only" : "auto");
  });
});
