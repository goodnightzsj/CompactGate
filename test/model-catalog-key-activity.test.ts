import { expect, it } from "vitest";
import { captureBody, openSseStream, postJson, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["/models", "/v1/models", "/anthropic/models", "/anthropic/v1/models"])(
  "keeps model discovery out of generation activity: %s", async endpoint => {
    const claude = endpoint.startsWith("/anthropic");
    const upstream = await startUpstream(async (req, res) => {
      await captureBody(req);
      writeJsonResponse(res, req.url?.endsWith("/models") ? { data: [{ id: "synthetic" }] }
        : claude ? { type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }
          : { id: "resp_synthetic", status: "completed", output: [] });
    });
    const route = { base_url: upstream.url, api_key: "synthetic-first", api_key_env: "" };
    const app = await startApp(upstream.url, upstream.url, claude ? { claude: { primary: route } } : { primary: route });
    const stream = await openSseStream(app.url + "/api/events");
    try {
      await stream.waitForEvent("snapshot");
      const response = await fetch(app.url + endpoint);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: [{ id: "synthetic" }] });
      await expect(stream.waitForEvent("key_activity", 80)).rejects.toThrow("Timed out");
      const generated = await postJson(app.url, claude ? "/anthropic/v1/messages" : "/v1/responses",
        claude ? { model: "synthetic", max_tokens: 20, messages: [{ role: "user", content: "hello" }] }
          : { model: "synthetic", input: "hello" });
      await generated.text();
      expect(generated.status).toBe(200);
      expect(await stream.waitForEvent("key_activity")).toMatchObject({ scope: claude ? "claude" : "codex" });
    } finally { await stream.close(); }
  }
);
