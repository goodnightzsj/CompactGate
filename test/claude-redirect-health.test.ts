import { expect, it } from "vitest";
import { captureBody, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([false, true])("settles Claude redirects only for generation (models=%s)", async models => {
  const seen: Array<{ key: string; path: string }> = [];
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    const key = String(req.headers["x-api-key"]);
    seen.push({ key, path: req.url! });
    if (key === "synthetic-A") {
      res.writeHead(302, { "content-type": "text/plain", location: "/login" });
      res.end("Synthetic account requires login.");
      return;
    }
    writeJsonResponse(res, { type: "message", id: "msg_synthetic", role: "assistant", model: "synthetic",
      content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const app = await startApp(undefined, undefined, { claude: { primary: {
    base_url: upstream.url, upstream_protocol: "anthropic_messages", api_key: "", api_key_env: "",
    api_keys: ["A", "B"].map(id => ({ id, label: id, enabled: true, api_key: `synthetic-${id}` }))
  } } });
  const statuses: number[] = [];
  for (let index = 0; index < 5; index++) {
    const response = await fetch(app.url + (models ? "/anthropic/v1/models" : "/anthropic/v1/messages"), {
      method: models ? "GET" : "POST", redirect: "manual", headers: { "content-type": "application/json" },
      ...(models ? {} : { body: JSON.stringify({ model: "synthetic", max_tokens: 10, messages: [{ role: "user", content: "Answer." }] }) })
    });
    statuses.push(response.status);
    await response.text();
    await waitForLogEntry(app.url, row => row.request_id === response.headers.get("x-compactgate-request-id"));
  }
  expect(statuses).toEqual(models ? [302, 302, 302, 302, 302] : [302, 302, 302, 200, 200]);
  expect(seen.map(item => item.key)).toEqual(models ? Array(5).fill("synthetic-A")
    : ["synthetic-A", "synthetic-A", "synthetic-A", "synthetic-B", "synthetic-B"]);
  expect(seen.every(item => item.path.endsWith(models ? "/models" : "/messages"))).toBe(true);
});
