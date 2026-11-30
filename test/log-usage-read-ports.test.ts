import { DatabaseSync } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { resolveLogDatabasePath } from "../src/server/logger.js";
import { displayTotalTokens } from "../src/ui/logs/log-token-metrics.js";
import { LogDetailPanel } from "../src/ui/logs/LogDetailRow.js";
import { formatMetricNumber } from "../src/ui/shared/format.js";
import { captureBody, postJson, startApp, startUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

const partial = { input_tokens_details: { cached_tokens: 12 }, output_tokens_details: { reasoning_tokens: 4 } };
it.each([
  { usage: partial, stored: 0, total: 16 },
  { usage: partial, stored: null, total: 16 },
  { usage: { ...partial, output_tokens: 8 }, stored: 8, total: 20 },
  { usage: { ...partial, input_tokens: 20, output_tokens: 8 }, stored: 0, total: 28 },
  { usage: { output_tokens_details: { cached_tokens: 3, reasoning_tokens: 4 } }, stored: 0, total: 4 },
  { usage: partial, stored: 91, total: 91 },
  { usage: { input_tokens: 0, output_tokens: 0 }, stored: 0, total: 0 },
  { usage: {}, stored: null, total: null }
])("reads the same effective total from historical rows: $usage, stored=$stored", async ({ usage, stored, total }) => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "resp_synthetic", model: "synthetic", status: "completed", output: [], usage }));
  });
  const app = await startApp(upstream.url);
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "hello" });
  await response.text();
  const id = response.headers.get("x-compactgate-request-id")!;
  await waitForLogEntry(app.url, row => row.request_id === id);
  const db = new DatabaseSync(resolveLogDatabasePath(app.config.getConfigPath()));
  try {
    db.prepare("UPDATE request_logs SET total_tokens = ? WHERE request_id = ?").run(stored, id);
    const page = (await fetch(app.url + "/api/logs/recent").then(res => res.json())).logs[0];
    const detail = await fetch(app.url + "/api/logs/" + id).then(res => res.json());
    const stats = await fetch(app.url + "/api/logs/stats?view=usage").then(res => res.json());
    expect([page.total_tokens, detail.total_tokens, displayTotalTokens(page)]).toEqual([total, total, total]);
    expect(stats.summary).toMatchObject({ requests: 1, usage_observed_requests: total === null ? 0 : 1, total_tokens: total ?? 0 });
    expect(detail.stored_total_tokens).toBe(stored === total ? undefined : stored);
    const markup = renderToStaticMarkup(createElement(LogDetailPanel, { entry: detail }));
    expect(markup).toContain('<span class="log-detail-total">' + formatMetricNumber(total) + '</span>');
    expect(markup).toContain('<dt>原始总量</dt><dd>' + formatMetricNumber(stored) + '</dd>');
    expect(db.prepare("SELECT total_tokens FROM request_logs WHERE request_id = ?").get(id)?.total_tokens).toBe(stored);
  } finally { db.close(); }
});
