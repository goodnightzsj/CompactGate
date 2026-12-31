import type { IncomingMessage, ServerResponse } from "node:http";
import { ConfigError, type ConfigStore } from "./config.js";
import {
  isRecord,
  parseHostFilter,
  parseNonNegativeInteger,
  parsePositiveInteger,
  parseRouteFilter,
  parseSearchFilter,
  parseStatusFilter,
  readJsonBody,
  sendJson,
  withClientDisconnectSignal
} from "./http-utils.js";
import type { RequestLogger } from "./logger.js";
import type { LogStatsOptions } from "./logger-analytics.js";
import { LogStatsBusyError } from "./log-stats-reader.js";
import type { CaptureReadResult, DebugCaptureWriter } from "./debug-capture.js";
import type { StudioEventBroadcaster } from "./studio-events.js";
import type { ServerRuntime } from "./server-runtime.js";
import type { ClaudeScene, LogDrilldownFilter, LogSearchRecoveryFilter, RequestResultCategory, StreamOutcome } from "../shared/types.js";
import { isClaudeScene } from "../shared/claude-scheduling.js";
import { DAY_MS, MAX_LOG_RANGE_DAYS } from "../shared/log-range.js";
import { isStreamOutcome } from "../shared/stream-outcome.js";
import { isRequestResultCategory } from "../shared/result-category.js";
import { isLogSearchRecoveryFilter } from "../shared/web-search-recovery.js";

export async function handleLogApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  runtime: ServerRuntime
): Promise<boolean> {
  const { configStore, logger, captureWriter, studioEvents } = runtime;

  if (req.method === "GET" && url.pathname === "/api/logs/recent") {
    const options = readLogPageQuery(url, configStore);
    await sendLogReadResponse(req, res, signal => logger.pageAsync(options, signal));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/logs/stats") {
    const options = readLogStatsQuery(url);
    await sendLogReadResponse(req, res, signal => logger.statsAsync(options, signal));
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/logs/maintenance/purge-bodies") {
    const body = await readJsonBody(req);
    if (!isRecord(body) || body.confirm !== true) {
      sendJson(res, 400, {
        error: "Body purge requires confirm: true."
      });
      return true;
    }

    const result = await logger.purgeStoredBodies();
    sendJson(res, 200, result);
    return true;
  }

  const bodyMatch = url.pathname.match(/^\/api\/logs\/([^/]+)\/body$/);
  if (req.method === "GET" && bodyMatch) {
    const requestId = bodyMatch[1];
    const result = logger.getStoredBodies(requestId);
    if (result.status === "not_found") {
      sendJson(res, 404, { error: "Request ID not found", request_id: requestId });
      return true;
    }
    if (result.status === "multiple") {
      sendJson(res, 409, { error: "Request ID not unique", request_id: requestId });
      return true;
    }
    res.setHeader("cache-control", "no-store");
    if (result.bodies.body_status === "purged") {
      sendJson(res, 410, {
        error: "Stored bodies have been purged",
        request_id: requestId,
        body_status: "purged"
      });
      return true;
    }
    if (result.bodies.body_status !== "present") {
      sendJson(res, 404, {
        error: "Stored bodies not available",
        request_id: requestId,
        body_status: result.bodies.body_status
      });
      return true;
    }
    sendJson(res, 200, result.bodies);
    return true;
  }

  const captureMatch = url.pathname.match(
    /^\/api\/logs\/([^/]+)\/capture(?:\/(download))?$/
  );
  if (req.method === "GET" && captureMatch) {
    await withLogReadSignal(req, res, signal => sendCaptureResponse(
      res,
      captureMatch[1],
      captureMatch[2] === "download",
      logger,
      captureWriter,
      studioEvents,
      signal
    ));
    return true;
  }

  const logByIdMatch = url.pathname.match(/^\/api\/logs\/([^/]+)$/);
  if (req.method === "GET" && logByIdMatch) {
    const requestId = logByIdMatch[1];
    const result = logger.getByRequestId(requestId);
    if (result.status === "not_found") {
      sendJson(res, 404, {
        error: "Request ID not found",
        request_id: requestId
      });
      return true;
    }
    if (result.status === "multiple") {
      sendJson(res, 409, {
        error: "Request ID not unique",
        request_id: requestId
      });
      return true;
    }
    sendJson(res, 200, result.entry);
    return true;
  }

  return false;
}

async function sendLogReadResponse(
  req: IncomingMessage,
  res: ServerResponse,
  read: (signal: AbortSignal) => Promise<unknown>
): Promise<void> {
  await withLogReadSignal(req, res, async signal => {
    const data = await read(signal);
    if (!res.destroyed) sendJson(res, 200, data);
  });
}

async function withLogReadSignal(
  req: IncomingMessage,
  res: ServerResponse,
  send: (signal: AbortSignal) => Promise<void>
): Promise<void> {
  await withClientDisconnectSignal(req, res, async signal => {
    try {
      await send(signal);
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof LogStatsBusyError)) throw error;
      res.setHeader("retry-after", "1");
      sendJson(res, 503, { error: error.message });
    }
  });
}

async function sendCaptureResponse(
  res: ServerResponse,
  requestId: string,
  download: boolean,
  logger: RequestLogger,
  captureWriter: DebugCaptureWriter,
  studioEvents: StudioEventBroadcaster,
  signal: AbortSignal
): Promise<void> {
  const lookup = logger.getCaptureByRequestId(requestId);
  if (lookup.status === "not_found") {
    sendJson(res, 404, {
      error: "Request ID not found",
      request_id: requestId
    });
    return;
  }
  if (lookup.status === "multiple") {
    sendJson(res, 409, {
      error: "Request ID not unique",
      request_id: requestId
    });
    return;
  }
  if (lookup.captureStatus === "pending") {
    sendJson(res, 202, {
      request_id: requestId,
      capture_status: "pending"
    });
    return;
  }
  if (lookup.captureStatus === "none") {
    sendJson(res, 404, {
      error: "Capture not available",
      request_id: requestId,
      capture_status: "none"
    });
    return;
  }
  if (lookup.captureStatus === "purged") {
    sendJson(res, 410, {
      error: "Capture has been purged",
      request_id: requestId,
      capture_status: "purged"
    });
    return;
  }

  let capture: CaptureReadResult;
  try {
    if (!lookup.capturePath) throw new Error("Registered capture has no path.");
    capture = await captureWriter.readCapture(lookup.capturePath, requestId, !download, signal);
    if (signal.aborted) return;
    if (capture.status === "unavailable") {
      throw new Error("Registered capture is not a managed regular file with the matching request ID.");
    }
  } catch (error) {
    if (signal.aborted) return;
    console.error(`Capture read failed for request ${requestId}:`, error);
    sendJson(res, 500, {
      error: "Capture could not be read.",
      request_id: requestId,
      capture_status: lookup.captureStatus
    });
    return;
  }
  if (capture.status === "missing") {
    const updatedEntry = logger.markCapturePurgedByRequestId(requestId);
    if (updatedEntry) {
      studioEvents.broadcastLog(updatedEntry, "update");
    }
    sendJson(res, 410, {
      error: "Capture is no longer available",
      request_id: requestId,
      capture_status: "purged"
    });
    return;
  }

  res.setHeader("cache-control", "no-store");
  if (!download) {
    sendJson(res, 200, capture.record);
    return;
  }

  const safeRequestId = requestId.replace(/[^a-z0-9-]/gi, "") || "capture";
  res.statusCode = 200;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader(
    "content-disposition",
    `attachment; filename="compactgate-capture-${safeRequestId}.json"`
  );
  res.setHeader("content-length", String(capture.content.byteLength));
  res.end(capture.content);
}

function readLogPageQuery(url: URL, configStore: ConfigStore) {
  const route = parseRouteFilter(url.searchParams.get("route"));
  const status = parseStatusFilter(url.searchParams.get("status"));
  const host = parseHostFilter(url.searchParams.get("host"));
  const search = parseSearchFilter(url.searchParams.get("search"));
  const responseModelParam = url.searchParams.get("response_model");
  let responseModel: string | null | undefined;
  if (responseModelParam !== null) {
    if (responseModelParam.length > 8192) throw new ConfigError("Log response model filter is too long.");
    responseModel = responseModelParam === "" ? null : responseModelParam;
  }
  const keyNameParam = url.searchParams.get("key_name");
  let keyName: string | null | undefined;
  if (keyNameParam !== null) {
    if (keyNameParam.length > 8192) throw new ConfigError("Log key name filter is too long.");
    keyName = keyNameParam === "" ? null : keyNameParam;
  }
  const profileIdParam = url.searchParams.get("profile_id");
  let profileId: string | null | undefined;
  if (profileIdParam !== null) {
    if (profileIdParam.length > 8192) throw new ConfigError("Log profile filter is too long.");
    profileId = profileIdParam === "" ? null : profileIdParam;
  }
  const minDurationParam = url.searchParams.get("min_duration_ms");
  let minDurationMs: number | undefined;
  if (minDurationParam !== null) {
    minDurationMs = /^\d+$/.test(minDurationParam) ? Number(minDurationParam) : Number.NaN;
    if (!Number.isSafeInteger(minDurationMs) || minDurationMs < 1) {
      throw new ConfigError("Log min_duration_ms must be a positive safe integer.");
    }
  }
  const maxDurationParam = url.searchParams.get("max_duration_ms");
  let maxDurationMs: number | undefined;
  if (maxDurationParam !== null) {
    maxDurationMs = /^\d+$/.test(maxDurationParam) ? Number(maxDurationParam) : Number.NaN;
    if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1) {
      throw new ConfigError("Log max_duration_ms must be a positive safe integer.");
    }
  }
  const minFirstTokenParam = url.searchParams.get("min_first_token_ms");
  let minFirstTokenMs: number | undefined;
  if (minFirstTokenParam !== null) {
    minFirstTokenMs = /^\d+$/.test(minFirstTokenParam) ? Number(minFirstTokenParam) : Number.NaN;
    if (!Number.isSafeInteger(minFirstTokenMs) || minFirstTokenMs < 1) {
      throw new ConfigError("Log min_first_token_ms must be a positive safe integer.");
    }
  }
  const maxFirstTokenParam = url.searchParams.get("max_first_token_ms");
  let maxFirstTokenMs: number | undefined;
  if (maxFirstTokenParam !== null) {
    maxFirstTokenMs = /^\d+$/.test(maxFirstTokenParam) ? Number(maxFirstTokenParam) : Number.NaN;
    if (!Number.isSafeInteger(maxFirstTokenMs) || maxFirstTokenMs < 1) {
      throw new ConfigError("Log max_first_token_ms must be a positive safe integer.");
    }
  }
  const minPostFirstTokenParam = url.searchParams.get("min_post_first_token_ms");
  let minPostFirstTokenMs: number | undefined;
  if (minPostFirstTokenParam !== null) {
    minPostFirstTokenMs = /^\d+$/.test(minPostFirstTokenParam) ? Number(minPostFirstTokenParam) : Number.NaN;
    if (!Number.isSafeInteger(minPostFirstTokenMs) || minPostFirstTokenMs < 1) {
      throw new ConfigError("Log min_post_first_token_ms must be a positive safe integer.");
    }
  }
  const maxPostFirstTokenParam = url.searchParams.get("max_post_first_token_ms");
  let maxPostFirstTokenMs: number | undefined;
  if (maxPostFirstTokenParam !== null) {
    maxPostFirstTokenMs = /^\d+$/.test(maxPostFirstTokenParam) ? Number(maxPostFirstTokenParam) : Number.NaN;
    if (!Number.isSafeInteger(maxPostFirstTokenMs) || maxPostFirstTokenMs < 1) {
      throw new ConfigError("Log max_post_first_token_ms must be a positive safe integer.");
    }
  }
  const minGenerationTpsParam = url.searchParams.get("min_generation_tps");
  let minGenerationTps: number | undefined;
  if (minGenerationTpsParam !== null) {
    minGenerationTps = /^\d+$/.test(minGenerationTpsParam) ? Number(minGenerationTpsParam) : Number.NaN;
    if (!Number.isSafeInteger(minGenerationTps) || minGenerationTps < 1) {
      throw new ConfigError("Log min_generation_tps must be a positive safe integer.");
    }
  }
  const maxGenerationTpsParam = url.searchParams.get("max_generation_tps");
  let maxGenerationTps: number | undefined;
  if (maxGenerationTpsParam !== null) {
    maxGenerationTps = /^\d+$/.test(maxGenerationTpsParam) ? Number(maxGenerationTpsParam) : Number.NaN;
    if (!Number.isSafeInteger(maxGenerationTps) || maxGenerationTps < 1) {
      throw new ConfigError("Log max_generation_tps must be a positive safe integer.");
    }
  }
  const outcomeParam = url.searchParams.get("outcome");
  let outcome: StreamOutcome | null | undefined;
  if (outcomeParam !== null) {
    if (outcomeParam === "") outcome = null;
    else if (isStreamOutcome(outcomeParam)) outcome = outcomeParam;
    else throw new ConfigError("Log outcome must be a known stream outcome or empty.");
  }
  const resultCategoryParam = url.searchParams.get("result_category");
  let resultCategory: RequestResultCategory | null | undefined;
  if (resultCategoryParam !== null) {
    if (resultCategoryParam === "") resultCategory = null;
    else if (isRequestResultCategory(resultCategoryParam)) resultCategory = resultCategoryParam;
    else throw new ConfigError("Log result_category must be a known result category or empty.");
  }
  const endpointParam = url.searchParams.get("endpoint");
  let endpoint: string | undefined;
  if (endpointParam !== null) {
    if (endpointParam.length === 0 || endpointParam.length > 8192) {
      throw new ConfigError("Log endpoint filter must be a non-empty string up to 8192 characters.");
    }
    endpoint = endpointParam;
  }
  const statusCodeParam = url.searchParams.get("status_code");
  let statusCode: number | undefined;
  if (statusCodeParam !== null) {
    statusCode = /^\d+$/.test(statusCodeParam) ? Number(statusCodeParam) : Number.NaN;
    if (!Number.isSafeInteger(statusCode) || statusCode < 100 || statusCode > 599) {
      throw new ConfigError("Log status_code must be an HTTP status code between 100 and 599.");
    }
  }
  const errorSummaryParam = url.searchParams.get("error_summary");
  let errorSummary: string | undefined;
  if (errorSummaryParam !== null) {
    const trimmed = errorSummaryParam.trim();
    if (trimmed.length === 0 || trimmed.length > 8192) {
      throw new ConfigError("Log error_summary filter must be a non-empty string up to 8192 characters.");
    }
    errorSummary = trimmed;
  }
  const sceneParam = url.searchParams.get("scene");
  let claudeScene: ClaudeScene | undefined;
  if (sceneParam !== null) {
    if (!isClaudeScene(sceneParam)) {
      throw new ConfigError("Log scene must be default, long_context, background, web_search, thinking or image.");
    }
    claudeScene = sceneParam;
  }
  const searchRecoveryParam = url.searchParams.get("search_recovery");
  let searchRecovery: LogSearchRecoveryFilter | undefined;
  if (searchRecoveryParam !== null) {
    if (!isLogSearchRecoveryFilter(searchRecoveryParam)) {
      throw new ConfigError("Log search_recovery must be any, success, failed, unsupported, remembered, wire_format, native_error or always.");
    }
    searchRecovery = searchRecoveryParam;
  }
  let drilldown: LogDrilldownFilter | undefined;
  if (["from", "to", "model", "calendar_tz"].some((key) => url.searchParams.has(key))) {
    if (!url.searchParams.get("from") || !url.searchParams.get("to")) {
      throw new ConfigError("Log drilldown requires both from and to.");
    }
    const { from, to } = readLogStatsRange(url);
    drilldown = { from, to };
    if (url.searchParams.has("model")) {
      const model = url.searchParams.get("model")!;
      if (model.length > 8192) throw new ConfigError("Log model filter is too long.");
      drilldown.model = model === "" ? null : model;
    }
  }
  const keepRecent = configStore.get().logging.keep_recent;
  const requestedLimit = parsePositiveInteger(url.searchParams.get("limit"), keepRecent);
  const limit = Math.min(requestedLimit, keepRecent);
  const offset = parseNonNegativeInteger(url.searchParams.get("offset"), 0);
  const cursor = url.searchParams.get("before_sequence");
  const beforeSequence = cursor === null ? undefined : parseNonNegativeInteger(cursor, 0);
  if (beforeSequence === 0 || (beforeSequence !== undefined && offset !== 0)) {
    throw new ConfigError("Log before_sequence must be a positive safe integer and cannot be combined with a nonzero offset.");
  }
  return {
    route, status, host, search, drilldown,
    ...(responseModel !== undefined ? { responseModel } : {}),
    ...(keyName !== undefined ? { keyName } : {}),
    ...(minDurationMs !== undefined ? { minDurationMs } : {}),
    ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
    ...(minFirstTokenMs !== undefined ? { minFirstTokenMs } : {}),
    ...(maxFirstTokenMs !== undefined ? { maxFirstTokenMs } : {}),
    ...(minPostFirstTokenMs !== undefined ? { minPostFirstTokenMs } : {}),
    ...(maxPostFirstTokenMs !== undefined ? { maxPostFirstTokenMs } : {}),
    ...(minGenerationTps !== undefined ? { minGenerationTps } : {}),
    ...(maxGenerationTps !== undefined ? { maxGenerationTps } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(resultCategory !== undefined ? { resultCategory } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(errorSummary !== undefined ? { errorSummary } : {}),
    ...(searchRecovery !== undefined ? { searchRecovery } : {}),
    ...(claudeScene !== undefined ? { claudeScene } : {}),
    ...(profileId !== undefined ? { profileId } : {}),
    limit, offset, beforeSequence
  };
}

function readLogStatsRange(url: URL): Pick<LogStatsOptions, "from" | "to" | "calendar_tz"> {
  const toTime = parseStatsTimestamp(url.searchParams.get("to"), Date.now(), "to");
  const fromTime = parseStatsTimestamp(
    url.searchParams.get("from"),
    toTime - DAY_MS,
    "from"
  );

  if (fromTime >= toTime) {
    throw new ConfigError("logs stats requires from to be earlier than to.");
  }
  const timeZone = url.searchParams.get("calendar_tz");
  const range = { from: new Date(fromTime).toISOString(), to: new Date(toTime).toISOString() };
  if (timeZone !== null) {
    if (/^[+-]/.test(timeZone)) throw new ConfigError("logs stats calendar_tz must be a named time zone.");
    let format: Intl.DateTimeFormat;
    try {
      format = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", era: "short" });
    } catch (error) {
      if (error instanceof RangeError) throw new ConfigError("logs stats calendar_tz must be a valid time zone.");
      throw error;
    }
    // The exclusive end may be midnight on the next date. Count only dates included in [from, to).
    if (calendarDay(toTime - 1, format) - calendarDay(fromTime, format) >= MAX_LOG_RANGE_DAYS) {
      throw new ConfigError(`logs stats range cannot exceed ${MAX_LOG_RANGE_DAYS} calendar days.`);
    }
    return { ...range, calendar_tz: timeZone };
  }
  if (toTime - fromTime > MAX_LOG_RANGE_DAYS * DAY_MS) {
    throw new ConfigError("logs stats range cannot exceed 31 days.");
  }
  return range;
}

function calendarDay(time: number, format: Intl.DateTimeFormat): number {
  const parts = Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, value]));
  const year = Number(parts.year);
  const utc = new Date(0);
  utc.setUTCFullYear(parts.era === "BC" ? 1 - year : year, Number(parts.month) - 1, Number(parts.day));
  return utc.getTime() / DAY_MS;
}

function readLogStatsQuery(url: URL): LogStatsOptions {
  const range = readLogStatsRange(url);
  const view = url.searchParams.get("view");
  if (view !== null && view !== "usage") {
    throw new ConfigError("logs stats view must be usage when supplied.");
  }
  if (view === "usage" && url.searchParams.get("overview") === "1") {
    throw new ConfigError("logs stats overview is unavailable for the usage view.");
  }
  const compare = url.searchParams.get("compare");
  if (compare !== null && compare !== "previous") {
    throw new ConfigError("logs stats compare must be previous when supplied.");
  }
  const routeParam = url.searchParams.get("route");
  const route = parseRouteFilter(routeParam);
  if (routeParam !== null && route === undefined) {
    throw new ConfigError("logs stats route must be primary, compact or claude.");
  }
  const sceneParam = url.searchParams.get("scene");
  const scene = sceneParam !== null && isClaudeScene(sceneParam) ? sceneParam : undefined;
  if (sceneParam !== null && scene === undefined) {
    throw new ConfigError(
      "logs stats scene must be default, long_context, background, web_search, thinking or image."
    );
  }
  const profileIdParam = url.searchParams.get("profile_id");
  let profileId: string | null | undefined;
  if (profileIdParam !== null) {
    if (profileIdParam.length > 8192) {
      throw new ConfigError("logs stats profile filter is too long.");
    }
    profileId = profileIdParam === "" ? null : profileIdParam;
  }
  const statusParam = url.searchParams.get("status");
  let status: "normal" | "error" | undefined;
  if (statusParam !== null) {
    if (statusParam !== "normal" && statusParam !== "error") {
      throw new ConfigError("logs stats status must be normal or error when supplied.");
    }
    status = statusParam;
  }
  const modelParam = url.searchParams.get("model");
  let model: string | null | undefined;
  if (modelParam !== null) {
    if (modelParam.length > 8192) {
      throw new ConfigError("logs stats model filter is too long.");
    }
    model = modelParam === "" ? null : modelParam;
  }
  return {
    ...range,
    includeOverview: url.searchParams.get("overview") === "1",
    ...(view === "usage" ? { view } : {}),
    ...(compare === "previous" ? { compare } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(scene !== undefined ? { scene } : {}),
    ...(profileId !== undefined ? { profile_id: profileId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(model !== undefined ? { model } : {})
  };
}

function parseStatsTimestamp(value: string | null, fallback: number, name: string): number {
  if (value === null || value.length === 0) {
    return fallback;
  }

  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!parts) {
    throw new ConfigError(`logs stats ${name} must be an RFC 3339 timestamp.`);
  }
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = parts.slice(1).map(part => Number(part ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const timestamp = Date.parse(value);
  if (day < 1 || day > (days[month - 1] ?? 0) || hour > 23 || minute > 59 || second > 59 ||
    offsetHour > 23 || offsetMinute > 59 || !Number.isFinite(timestamp)) {
    throw new ConfigError(`logs stats ${name} must be an RFC 3339 timestamp.`);
  }
  return timestamp;
}
