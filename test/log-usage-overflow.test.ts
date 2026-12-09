import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { StudioLogEvent } from "../src/shared/types.js";
import { resolveLogDatabasePath } from "../src/server/logger.js";
import { displayTotalTokens } from "../src/ui/logs/log-token-metrics.js";
import { formatMetricNumber, formatCompactMetricNumber } from "../src/ui/shared/format.js";
import { captureBody, openSseStream, postJson, startApp, startUpstream, waitForLogEntry, writeJsonResponse } from "./helpers/server-test-utils.js";

const max = Number.MAX_SAFE_INTEGER;

it("keeps measured decimal rates readable while hiding unrepresentable counts", () => {
  expect(formatMetricNumber(12.3)).toBe("12.3");
  expect(formatCompactMetricNumber(12.3)).toBe("12.3");
  expect(formatMetricNumber(max + 1)).toBe("-");
  expect(formatCompactMetricNumber(max + 1)).toBe("-");
});

it.each([
  { name: "safe boundary", usage: { input_tokens: max - 1, output_tokens: 1 }, total: max },
  { name: "input plus output", usage: { input_tokens: max, output_tokens: 1 }, total: null },
  { name: "cache TTL buckets", usage: { input_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: max, ephemeral_1h_input_tokens: 1 } }, total: null }
])("keeps live, stored and displayed usage consistent for $name", async ({ usage, total }) => {
  const upstream = await startUpstream(async (req, res) => {
    await captureBody(req);
    writeJsonResponse(res, { status: "completed", output: [], usage });
  });
  const app = await startApp(upstream.url);
  const events = await openSseStream(`${app.url}/api/events`);
  await events.waitForEvent("snapshot");
  try {
    const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "hello" });
    expect(response.status).toBe(200);
    await response.text();
    const id = response.headers.get("x-compactgate-request-id")!;
    const live = await events.waitForEvent("log") as StudioLogEvent;
    const pageResponse = await fetch(`${app.url}/api/logs/recent`);
    expect(pageResponse.status).toBe(200);
    const page = (await pageResponse.json()).logs.find((row: { request_id: string }) => row.request_id === id);
    const detailResponse = await fetch(`${app.url}/api/logs/${id}`);
    expect(detailResponse.status).toBe(200);
    const detail = await detailResponse.json();
    expect([live.entry.total_tokens, page.total_tokens, detail.total_tokens, displayTotalTokens(page)]).toEqual([total, total, total, total]);
    const stats = await fetch(`${app.url}/api/logs/stats?view=usage`);
    expect(stats.status).toBe(total === null ? 500 : 200);
    const result = await stats.json();
    if (total === null) expect(result.error).toContain("safe integer range");
    else expect(result.summary.total_tokens).toBe(total);
  } finally { await events.close(); }
});

it.each([9007199254740992n, -9223372036854775808n])("reads an existing out-of-range integer %s without poisoning log pages", async value => {
  const upstream = await startUpstream(async (req, res) => { await captureBody(req); writeJsonResponse(res, { output: [] }); });
  const app = await startApp(upstream.url);
  const response = await postJson(app.url, "/v1/responses", { model: "synthetic", input: "hello" });
  await response.text();
  const id = response.headers.get("x-compactgate-request-id")!;
  await waitForLogEntry(app.url, row => row.request_id === id);
  const db = new DatabaseSync(resolveLogDatabasePath(app.config.getConfigPath()));
  try { db.prepare("UPDATE request_logs SET total_tokens = ?, input_tokens = 1 WHERE request_id = ?").run(value, id); }
  finally { db.close(); }
  const page = await fetch(`${app.url}/api/logs/recent`);
  expect(page.status).toBe(200);
  const entry = (await page.json()).logs[0];
  expect(entry).toMatchObject({ input_tokens: 1, total_tokens: null });
  expect(displayTotalTokens(entry)).toBeNull();
  expect((await fetch(`${app.url}/api/logs/${id}`)).status).toBe(200);
});
