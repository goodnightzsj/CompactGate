import { expect, it } from "vitest";
import { fetchJson, postJson, startApp, startJsonUpstream, startUpstream, captureBody, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["primary", "split"] as const)("uses the selected profile's compact model on the first failover request (target mode: %s)", async targetMode => {
  const a = await startJsonUpstream({ error: { message: "invalid api key" } }, 401);
  const models: string[] = [];
  const b = await startUpstream(async (req, res) => {
    const request = JSON.parse((await captureBody(req)).toString());
    models.push(request.model);
    if (request.model !== "compact-b") return writeJsonResponse(res, { error: { message: "model not found" } }, 400);
    writeJsonResponse(res, { id: "synthetic-compact", output: [{ type: "compaction", encrypted_content: "synthetic-encrypted" }] });
  });
  const app = await startApp(a.url, a.url);
  let splitCalls = 0;
  const split = await startUpstream(async (req, res) => {
    splitCalls++;
    const request = JSON.parse((await captureBody(req)).toString());
    models.push(request.model);
    writeJsonResponse(res, { output: [{ type: "compaction", encrypted_content: "synthetic-split" }] });
  });
  const ids: string[] = [];
  for (const [name, url] of [["a", a.url], ["b", b.url]]) {
    const result = await fetchJson<{ profile_scopes: { codex: { profiles: { name: string; id: string }[] } } }>(app.url + "/api/config/profiles", "POST", {
      scope: "codex", name: "synthetic-" + name,
      config: { primary: { base_url: url, api_key: "synthetic-key-" + name },
        compact: { upstream_mode: name === "b" ? targetMode : "primary", base_url: split.url,
          model_mode: "custom", model_override: "compact-" + name } }
    });
    expect(result.response.status).toBe(200);
    ids.push(result.body.profile_scopes.codex.profiles.find(p => p.name === "synthetic-" + name)!.id);
  }
  await postJson(app.url, "/api/config/profiles/apply", { scope: "codex", profile_id: ids[0] });
  const failed = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "quarantine a" });
  expect(failed.status).toBe(401);
  await failed.text();
  const preview = await postJson(app.url, "/api/test-route", {
    path: "/v1/responses/compact", body: { model: "synthetic", input: "preview" }
  });
  expect(await preview.json()).toMatchObject({ target_model: "compact-b", upstream_url: `${b.url}/responses/compact` });
  const first = await postJson(app.url, "/v1/responses/compact", { model: "synthetic", input: "first compaction" });
  await first.text();
  expect(splitCalls).toBe(0);
  const second = await postJson(app.url, "/v1/responses/compact", { model: "synthetic", input: "second compaction" });
  await second.text();
  expect({ models, statuses: [first.status, second.status] }).toEqual({ models: ["compact-b", "compact-b"], statuses: [200, 200] });
  expect(splitCalls).toBe(targetMode === "split" ? 1 : 0);
});
