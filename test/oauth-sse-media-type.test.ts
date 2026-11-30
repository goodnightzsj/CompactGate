import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { afterEach, describe, expect, it, vi } from "vitest";
import { oauthTestProvider } from "./helpers/oauth-test-provider.js";
import { captureRequest, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

afterEach(() => vi.restoreAllMocks());

const item = {
  id: "msg_case", type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "complete answer" }]
};
const events = [
  { type: "response.created", response: { id: "resp_case", model: "test-model", status: "in_progress" } },
  { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "complete answer" },
  { type: "response.output_item.done", output_index: 0, item },
  { type: "response.done", response: {
    id: "resp_case", model: "test-model", status: "completed", output: [item],
    usage: { input_tokens: 12, output_tokens: 3 }
  } }
];

describe("Codex media type normalization at both HTTP ingresses", () => {
  for (const scope of ["codex", "claude"] as const) {
    for (const stream of [false, true]) {
      it.each(["text/event-stream; charset=utf-8", "Text/Event-Stream; charset=utf-8", "TEXT/EVENT-STREAM"])(
        `${scope} stream=${stream} converts %s to the client contract`,
        async contentType => {
          const issuer = oauthTestProvider("openai-codex");
          const upstream = await startUpstream(async (req, res) => {
            await captureRequest(req);
            res.writeHead(200, { "content-type": contentType });
            res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
          });
          vi.spyOn(https, "request").mockImplementation(((target: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => {
            if (!(target instanceof URL)) throw new Error("Unexpected synthetic OAuth HTTP signature.");
            return http.request(new URL(target.pathname + target.search, upstream.url), {
              ...options, agent: undefined, headers: { ...options.headers, host: target.host }
            }, callback);
          }) as typeof https.request);
          const app = await startApp(undefined, undefined, { primary_failover: { auto_schedule: false } }, issuer);
          const accountId = await issuer.authorize(app.config.oauth);
          await app.config.saveOAuthProfile(scope, accountId, `Synthetic ${scope}`, "test-model", app.config.revision);
          await app.config.applyProfile(scope, app.config.toPublicConfig().profile_scopes[scope].profiles[0].id);

          const response = await postJson(app.url, scope === "codex" ? "/v1/responses" : "/anthropic/v1/messages",
            scope === "codex" ? { model: "test-model", input: "hello", stream }
              : { model: "test-model", max_tokens: 30, messages: [{ role: "user", content: "hello" }], stream });
          const body = await response.text();
          const log = await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
          expect.soft(response.status).toBe(200);
          expect.soft(response.headers.get("content-type")?.toLowerCase()).toContain(stream ? "text/event-stream" : "application/json");
          expect.soft(body).toContain("complete answer");
          if (stream) {
            expect.soft(body).toContain(scope === "codex" ? "response.completed" : "message_stop");
            expect.soft(body).not.toContain("upstream_stream_incomplete");
            expect.soft(body).not.toContain("response.done");
          } else {
            let parsed: unknown;
            try { parsed = JSON.parse(body); } catch { parsed = null; }
            expect.soft(parsed).toMatchObject(scope === "codex" ? { status: "completed", output: [item] }
              : { type: "message", stop_reason: "end_turn", content: [{ type: "text", text: "complete answer" }] });
          }
          expect.soft(log.error_summary).toBeNull();
          expect.soft(log.stream_outcome).toBe("success");
        }
      );
    }
  }
});
