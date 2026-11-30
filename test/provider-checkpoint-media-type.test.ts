import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["text/event-stream; charset=utf-8", "Text/Event-Stream; charset=utf-8", "TEXT/EVENT-STREAM"])(
  "retains a complete native Responses checkpoint from %s",
  async contentType => {
    const requests: Record<string, unknown>[] = [];
    const answer = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Recorded eu-west-2." }] };
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body.toString());
      requests.push(body);
      if (body.previous_response_id) {
        writeJsonResponse(res, { error: { type: "invalid_request_error", code: "previous_response_not_found", message: "Synthetic missing continuation" } }, 400);
        return;
      }
      const events = [
        { type: "response.created", response: { id: "resp_case_checkpoint", status: "in_progress", output: [] } },
        { type: "response.completed", response: { id: "resp_case_checkpoint", status: "completed", output: [answer] } }
      ];
      res.writeHead(200, { "content-type": contentType });
      res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
    });
    const app = await startApp(upstream.url, upstream.url, {
      primary_failover: { auto_schedule: false, state_recovery_retention_hours: 1 }
    });
    const headers = { "x-compactgate-session": "synthetic-mime-case-checkpoint" };
    const first = await postJson(app.url, "/v1/responses", {
      model: "synthetic-model", input: "Remember eu-west-2.", stream: true
    }, headers);
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("response.completed");
    const log = await waitForLogEntry(app.url, entry => entry.request_id === first.headers.get("x-compactgate-request-id"));
    expect(log.stream_outcome).toBe("success");
    const next = await postJson(app.url, "/v1/responses", {
      model: "synthetic-model", input: "Which region?", previous_response_id: "resp_case_checkpoint", stream: true
    }, headers);
    expect(await next.text()).toContain("response.completed");
    expect.soft(next.status).toBe(200);
    expect.soft(requests).toHaveLength(3);
    expect.soft(requests[2]?.input).toEqual([
      { type: "message", role: "user", content: "Remember eu-west-2." },
      answer,
      { type: "message", role: "user", content: "Which region?" }
    ]);
  }
);
