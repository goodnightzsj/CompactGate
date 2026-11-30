import { describe, expect, it } from "vitest";
import { captureBody, postJson, startApp, startUpstream } from "./helpers/server-test-utils.js";

describe("Chat synthesis compaction error framing", () => {
  it.each([400, 429, 503].flatMap(status => [false, true].map(stream => ({ status, stream }))))(
    "HTTP upstream=$status clientStream=$stream returns a readable error matching its media type", async ({ status, stream }) => {
      const error = { error: { type: "invalid_request_error", code: "synthetic_rejection", message: "Synthetic compaction rejection." } };
      const upstream = await startUpstream(async (req, res) => {
        await captureBody(req);
        res.writeHead(status, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify(error));
      });
      const app = await startApp(upstream.url, undefined, { primary: { upstream_protocol: "openai_chat" } });
      const response = await postJson(app.url, "/v1/responses", { model: "fixture", stream, input: [
        { type: "message", role: "user", content: "Summarize this synthetic context." },
        { type: "compaction_trigger" }
      ] });
      const text = await response.text();
      expect(response.status).toBe(status);
      expect(text).toContain(error.error.message);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(JSON.parse(text)).toEqual(error);
    }
  );
});
