import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([false, true].flatMap(compact => ["none", "other-success", "other-success-before", "same-model-success", "other-failure"].map(interleave => ({ compact, interleave }))))(
  "resets the successful model's counter with $interleave interleaved, compact=$compact", async ({ compact, interleave }) => {
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { arrived = resolve; });
    const seen: Array<{ model: string; key: string; action: string }> = [];
    const upstream = await startUpstream(async (req, res) => {
      const body = JSON.parse(await captureBody(req));
      const key = String(req.headers.authorization);
      const action = body.metadata.action;
      seen.push({ model: body.model, key, action });
      if (action === "slow-success") { arrived(); await gate; }
      const fail = key === "Bearer synthetic-first" && action === "failure";
      writeJsonResponse(res, fail ? { error: { code: "model_not_found", message: `model ${body.model} not found` } }
        : { id: `resp_${seen.length}`, status: "completed", model: body.model,
          output: req.url?.endsWith("/compact") ? [{ type: "compaction", encrypted_content: "synthetic-state" }] : [] }, fail ? 404 : 200);
    });
    const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "fill_first",
      api_keys: ["first", "second"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) };
    const compactConfig = { ...DEFAULT_CONFIG.compact, upstream_mode: "primary", model_mode: "custom", model_override: "model-b" };
    const app = await startApp(upstream.url, undefined, { primary, compact: compactConfig,
      profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary, compact: compactConfig } }] } } });
    let sequence = 0;
    const send = async (model: string, action: string) => {
      const compactRequest = compact && model === "model-b";
      const response = await postJson(app.url, compactRequest ? "/v1/responses/compact" : "/v1/responses", {
        model: compactRequest ? "compact-client-model" : model, input: action, metadata: { action, sequence: sequence++ }
      });
      await response.text();
      await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
      return response.status;
    };
    for (let index = 0; index < 10; index++) expect(await send("model-b", "failure")).toBe(404);
    if (interleave === "other-success-before") expect(await send("model-a", "success")).toBe(200);
    const slow = send("model-b", "slow-success");
    try {
      await started;
      if (interleave !== "none" && interleave !== "other-success-before") {
        expect(await send(interleave === "same-model-success" ? "model-b" : "model-a", interleave === "other-failure" ? "failure" : "success"))
          .toBe(interleave === "other-failure" ? 404 : 200);
      }
      release();
      expect(await slow).toBe(200);
      expect(await send("model-b", "failure")).toBe(404);
      const next = await send("model-b", "failure");
      expect({ status: next, key: seen.at(-1)?.key }).toEqual(interleave === "other-failure"
        ? { status: 200, key: "Bearer synthetic-second" }
        : { status: 404, key: "Bearer synthetic-first" });
    } finally { release(); await slow; }
  }
);
