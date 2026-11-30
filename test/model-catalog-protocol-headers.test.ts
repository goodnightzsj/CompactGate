import { expect, it } from "vitest";
import { factoryClientUserAgent } from "../src/server/config-defaults.js";
import { startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["openai_responses", "openai_chat"] as const)("both Studio scopes use %s headers for the same upstream", async upstream_protocol => {
  const seen: Array<Record<string, unknown>> = [];
  const upstream = await startUpstream((req, res) => {
    const h = req.headers;
    seen.push({ bearer: h.authorization, originator: h.originator, ua: h["user-agent"], version: h["anthropic-version"],
      app: h["x-app"], apiKey: h["x-api-key"], anthropicKey: h["anthropic-api-key"], extra: h["x-fixture"] });
    writeJsonResponse(res, { data: [{ id: "shared" }] }, h["anthropic-version"] ? 400 : 200);
  });
  const route = { base_url: upstream.url, upstream_protocol, api_key: "synthetic", extra_headers: { "x-fixture": "yes" } };
  const app = await startApp(upstream.url, undefined, { primary: route, claude: { primary: route } });
  for (const scope of ["openai", "claude"]) {
    expect(await (await fetch(`${app.url}/api/${scope}/models`)).json()).toMatchObject({ models: ["shared"], error: null });
  }
  expect(seen[1]).toEqual(seen[0]);
  expect(seen[0]).toEqual({ bearer: "Bearer synthetic", originator: "codex_cli_rs", ua: factoryClientUserAgent("codex"),
    version: undefined, app: undefined, apiKey: undefined, anthropicKey: undefined, extra: "yes" });
});
