import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["primary", "split"].flatMap(upstreamMode => [false, true].map(stream => ({ upstreamMode, stream }))))(
  "preserves native compaction policy for mode=$upstreamMode SSE=$stream", async ({ upstreamMode, stream }) => {
    const state = {
      type: "compaction", id: "cmp_bridge_source",
      encrypted_content: "The deployment region is eu-west-2. Preserve this location for the remaining task."
    };
    const tail = { type: "message", role: "user", content: "Continue the deployment." };
    const seen: Record<string, unknown>[] = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse((await captureRequest(req)).body);
      seen.push(body);
      if (req.url === "/v1/responses/compact") {
        const response = { id: "cmp_response", object: "response.compaction", status: "completed", output: [state] };
        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
        } else writeJsonResponse(res, response);
      } else writeJsonResponse(res, { id: "resp_follow", status: "completed", output: [] });
    });
    const app = await startApp(upstream.url, upstream.url, {
      compact: { upstream_mode: upstreamMode, model_template: "{model}" },
      primary_failover: { auto_schedule: false, state_recovery_retention_hours: 0 }
    });
    const compact = await postJson(app.url, "/v1/responses/compact", {
      model: "fixture", stream, store: false,
      input: [{ type: "message", role: "user", content: "Remember region eu-west-2." }]
    });
    expect(compact.status).toBe(200);
    await compact.text();
    await waitForLogEntry(app.url, row => row.request_id === compact.headers.get("x-compactgate-request-id"));
    const follow = await postJson(app.url, "/v1/responses", { model: "fixture", store: false, input: [state, tail] });
    expect(follow.status).toBe(200);
    await follow.text();
    expect(seen).toHaveLength(2);
    if (upstreamMode === "primary") {
      expect(seen[1].input).toEqual([state, tail]);
      expect(follow.headers.get("x-compactgate-context-fidelity")).toBeNull();
    } else {
      expect(seen[1].input).toEqual([
        { type: "message", role: "assistant", content: [{ type: "output_text", text: state.encrypted_content }] }, tail
      ]);
      expect(follow.headers.get("x-compactgate-context-fidelity")).toBe("summary");
    }
  }
);
