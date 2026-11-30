import { expect, it } from "vitest";
import { captureRequest, postJson, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([0, 1].flatMap(activeThreshold => [0, 1].flatMap(profileThreshold =>
  ["synthetic", "claude-haiku-synthetic"].map(model => ({ activeThreshold, profileThreshold, model })))))
  ("matches explicit Claude preview to forwarding: active=$activeThreshold profile=$profileThreshold model=$model",
    async ({ activeThreshold, profileThreshold, model }) => {
      const sent: Array<{ path: string | undefined; body: { model: string } }> = [];
      const upstream = await startUpstream(async (req, res) => {
        sent.push({ path: req.url, body: JSON.parse((await captureRequest(req)).body.toString()) });
        writeJsonResponse(res, { id: "synthetic", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: "end_turn" });
      });
      const app = await startApp(undefined, undefined, { claude: { long_context_bytes: activeThreshold } });
      const saved = await app.config.saveProfile("claude", "Synthetic", { claude: {
        primary: { base_url: upstream.url, api_key: "synthetic", api_key_env: "" }, long_context_bytes: profileThreshold,
        model_map: { default: "synthetic-mapped" }
      } });
      const id = saved.profile_scopes!.claude!.profiles![0].id;
      const revision = app.config.revision;
      const headers = { "x-compactgate-profile": id };
      const body = { model, max_tokens: 20, messages: [{ role: "user", content: "synthetic message" }] };
      const response = await postJson(app.url, "/api/test-route", { path: "/anthropic/v1/messages", headers, body });
      expect(response.status).toBe(200);
      const preview = await response.json();
      expect(sent).toHaveLength(0);
      const actual = await postJson(app.url, "/anthropic/v1/messages", body, headers);
      await actual.text();
      expect(actual.status).toBe(200);
      const expectedScene = activeThreshold ? "long_context" : model.includes("haiku") ? "background" : "default";
      expect(actual.headers.get("x-compactgate-claude-scene")).toBe(expectedScene);
      expect(preview).toMatchObject({ claude_scene: expectedScene, profile_id: id, profile_source: "explicit",
        target_model: "synthetic-mapped", upstream_url: new URL("/v1/messages", upstream.url).href });
      expect(sent).toEqual([{ path: "/v1/messages", body: { ...body, model: "synthetic-mapped" } }]);
      expect(app.config.revision).toBe(revision);
    });
