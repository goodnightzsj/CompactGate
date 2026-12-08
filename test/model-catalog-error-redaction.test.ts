import { expect, it } from "vitest";
import { startApp, startUpstream } from "./helpers/server-test-utils.js";

it.each(["openai", "claude"])("does not expose a private malformed %s catalog body through the management error", async scope => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(req.headers.authorization);
  });
  const route = { base_url: upstream.url, api_key: "fake-secret", api_key_env: "" };
  const app = await startApp(upstream.url, undefined, { primary: route, claude: { primary: route } });
  const response = await fetch(`${app.url}/api/${scope}/models`);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ models: [], error: expect.any(String) });
  expect(JSON.stringify(body)).not.toContain("fake-secret");
});
