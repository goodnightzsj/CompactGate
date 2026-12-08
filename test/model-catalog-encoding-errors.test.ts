import { expect, it } from "vitest";
import { startApp, startUpstream } from "./helpers/server-test-utils.js";

it.each(["openai", "claude"])("keeps an untrusted %s catalog encoding out of management errors", async scope => {
  const secret = "synthetic-audit20-catalog-secret";
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, {
      "content-type": "application/json",
      "content-encoding": String(req.headers.authorization).replace(/^Bearer /, "")
    });
    res.end(JSON.stringify({ data: [] }));
  });
  const route = { base_url: upstream.url, api_key: secret, api_key_env: "" };
  const app = await startApp(upstream.url, undefined, { primary: route, claude: { primary: route } });
  const response = await fetch(`${app.url}/api/${scope}/models`);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ models: [], error: expect.any(String) });
  expect(JSON.stringify(body)).not.toContain(secret);
});

it.each(["openai", "claude"])("reports a safe decode failure for an ordinary invalid %s catalog gzip", async scope => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
    res.end("invalid gzip");
  });
  const route = { base_url: upstream.url, api_key: "synthetic-audit20-control-secret", api_key_env: "" };
  const app = await startApp(upstream.url, undefined, { primary: route, claude: { primary: route } });
  const response = await fetch(`${app.url}/api/${scope}/models`);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ models: [], error: expect.stringContaining("Failed to decode") });
  expect(JSON.stringify(body)).not.toContain(route.api_key);
});
