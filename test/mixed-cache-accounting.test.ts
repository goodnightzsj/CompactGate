import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { resolveLogDatabasePath } from "../src/server/logger.js";
import { cachedInputTotalTokens, displayTotalTokens } from "../src/ui/logs/log-token-metrics.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

it.each([false, true])("counts additive cache reads and writes exactly once (duplicate read alias: %s)", async duplicate => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_synthetic", type: "message", role: "assistant", model: "synthetic",
      content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
      usage: { input_tokens: 5, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 50,
        ...(duplicate && { input_tokens_details: { cached_tokens: 100 } }) } }));
  });
  const app = await startApp(undefined, undefined, { claude: { base_url: upstream.url } });
  const response = await postJson(app.url, "/anthropic/v1/messages", { model: "synthetic", max_tokens: 10,
    messages: [{ role: "user", content: "test" }] });
  expect(response.status).toBe(200);
  await response.text();
  const id = response.headers.get("x-compactgate-request-id");
  const row = await waitForLogEntry(app.url, row => row.request_id === id);
  expect.soft(row).toMatchObject({ cached_input_tokens: 150, total_tokens: 165 });

  // Older rows retained the true split but stored the read-only alias as the aggregate.
  const db = new DatabaseSync(resolveLogDatabasePath(app.config.getConfigPath()));
  try {
    db.prepare("UPDATE request_logs SET cached_input_tokens = 100, total_tokens = 115 WHERE request_id = ?").run(id);
    const stats = await (await fetch(app.url + "/api/logs/stats?view=usage")).json();
    expect.soft(stats.summary).toMatchObject({ input_tokens: 155, output_tokens: 10, cache_read_tokens: 100,
      cache_creation_tokens: 50, total_tokens: 165 });
    const old = await waitForLogEntry(app.url, row => row.request_id === id);
    expect.soft(cachedInputTotalTokens(old)).toBe(150);
    expect.soft(displayTotalTokens(old)).toBe(165);
    expect(db.prepare("SELECT total_tokens FROM request_logs WHERE request_id = ?").get(id)?.total_tokens).toBe(115);
  } finally { db.close(); }
});
