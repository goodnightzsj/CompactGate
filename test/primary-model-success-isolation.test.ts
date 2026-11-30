import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/server/config-defaults.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([false, true].flatMap(compactRoute => ["none", "different-model", "same-model"].map(interleave => ({ compactRoute, interleave }))))(
  "keeps model-specific failure evidence with $interleave success, compact=$compactRoute", async ({ compactRoute, interleave }) => {
  const seen: Array<{ model: string; key: string }> = [];
  const upstream = await startUpstream(async (req, res) => {
    const body = JSON.parse(await captureBody(req));
    const key = String(req.headers.authorization);
    seen.push({ model: body.model, key });
    const fail = body.model === "unavailable-model" && key === "Bearer synthetic-first" && body.input !== "success";
    writeJsonResponse(res, fail ? { error: { code: "model_not_found", message: "model unavailable-model not found" } }
      : { id: `resp_${seen.length}`, status: "completed", model: body.model,
        output: req.url?.endsWith("/compact") ? [{ type: "compaction", encrypted_content: "synthetic-compact" }] : [] }, fail ? 404 : 200);
  });
  const primary = { ...DEFAULT_CONFIG.primary, base_url: upstream.url, api_key: "", api_key_env: "", key_strategy: "fill_first",
    api_keys: ["first", "second"].map(id => ({ id, label: id, api_key: `synthetic-${id}`, enabled: true })) };
  const compact = { ...DEFAULT_CONFIG.compact, upstream_mode: "primary", model_mode: "custom", model_override: "unavailable-model" };
  const app = await startApp(upstream.url, undefined, { primary, compact, primary_failover: { auto_schedule: true },
    profile_scopes: { codex: { active_profile_id: "pool", profiles: [{ id: "pool", name: "Pool", config: { primary, compact } }] } } });
  let sequence = 0;
  const send = async (model: string, input: string) => {
    const compactRequest = compactRoute && model === "unavailable-model";
    const response = await postJson(app.url, compactRequest ? "/v1/responses/compact" : "/v1/responses", {
      model: compactRequest ? "compact-client-model" : model, input, metadata: { sequence: sequence++ }
    });
    await response.text();
    await waitForLogEntry(app.url, entry => entry.request_id === response.headers.get("x-compactgate-request-id"));
    return response.status;
  };
  for (let index = 0; index < 11; index++) {
    expect(await send("unavailable-model", "fail")).toBe(404);
    if (interleave !== "none" && index < 10) {
      expect(await send(interleave === "same-model" ? "unavailable-model" : "available-model", "success")).toBe(200);
      expect(seen.at(-1)?.key).toBe("Bearer synthetic-first");
    }
  }
  const next = await send("unavailable-model", "retry");
  expect({ status: next, key: seen.at(-1)?.key }).toEqual(interleave === "same-model"
    ? { status: 404, key: "Bearer synthetic-first" }
    : { status: 200, key: "Bearer synthetic-second" });
});
