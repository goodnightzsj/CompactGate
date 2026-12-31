import type {
  DecisionStage,
  DecisionTraceEvent,
  RequestDecisionTrace
} from "../shared/types.js";

/** Bounded per-request timeline: enough to explain selection and outcome, never unbounded. */
export const MAX_DECISION_TRACE_EVENTS = 64;
const MAX_SUMMARY_LENGTH = 240;
const MAX_DETAIL_STRING_LENGTH = 160;
const MAX_DETAIL_KEYS = 16;
const SECRET_LIKE = /(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S+)/gi;

export function redactTraceText(value: string, maxLength: number): string {
  const scrubbed = value.replace(SECRET_LIKE, "[redacted]");
  return scrubbed.length > maxLength ? `${scrubbed.slice(0, maxLength - 1)}…` : scrubbed;
}

/**
 * Records why a request took the path it did. Synchronous and allocation-light
 * because it runs on the proxy hot path; a trace is diagnostic metadata, never
 * a reason for a request to fail. Callers pass only structured, non-secret
 * values (ids, labels, hosts, status codes, reason codes).
 */
export class DecisionTraceCollector {
  private readonly events: DecisionTraceEvent[] = [];
  private dropped = 0;
  private sequence = 0;

  constructor(
    private readonly startedAt: number,
    private readonly maxEvents = MAX_DECISION_TRACE_EVENTS
  ) {}

  get size(): number {
    return this.events.length;
  }

  add(
    stage: DecisionStage,
    outcome: string,
    summary: string,
    detail?: Record<string, string | number | boolean | null>
  ): void {
    if (this.events.length >= this.maxEvents) {
      // Keep the opening selection and the latest outcome: drop from the middle.
      this.events.splice(Math.floor(this.maxEvents / 2), 1);
      this.dropped += 1;
    }
    this.sequence += 1;
    const event: DecisionTraceEvent = {
      seq: this.sequence,
      at_ms: Math.max(0, Math.round(performance.now() - this.startedAt)),
      stage,
      outcome,
      summary: redactTraceText(summary, MAX_SUMMARY_LENGTH)
    };
    if (detail) {
      const clean: Record<string, string | number | boolean | null> = {};
      for (const [key, value] of Object.entries(detail)) {
        if (Object.keys(clean).length >= MAX_DETAIL_KEYS) break;
        if (typeof value === "string") clean[key] = redactTraceText(value, MAX_DETAIL_STRING_LENGTH);
        else if (typeof value === "number" && Number.isFinite(value)) clean[key] = value;
        else if (typeof value === "boolean" || value === null) clean[key] = value;
      }
      if (Object.keys(clean).length > 0) event.detail = clean;
    }
    this.events.push(event);
  }

  finish(): RequestDecisionTrace | null {
    if (this.events.length === 0) return null;
    return {
      version: 1,
      events: this.events.map((event) => ({
        ...event,
        ...(event.detail ? { detail: { ...event.detail } } : {})
      })),
      dropped_events: this.dropped
    };
  }
}

const DECISION_STAGES: ReadonlySet<string> = new Set([
  "route", "profile", "credential", "protocol", "upstream", "recovery", "result"
]);

/** Short, bounded error text for timeline summaries. */
export function traceErrorSummary(errorSummary: string | null | undefined): string | null {
  if (!errorSummary) return null;
  return redactTraceText(errorSummary, 140);
}

/** One provider-state recovery attempt as recorded on the timeline. */
export interface RecoveryTraceAttempt {
  strategy: string;
  status: number;
  errorCode: string | null;
  compiled: { fidelity: string };
}

/** Record each provider-state recovery attempt shared by the OpenAI proxy flows. */
export function traceRecoveryAttempts(
  trace: DecisionTraceCollector,
  attempts: ReadonlyArray<RecoveryTraceAttempt>
): void {
  for (const attempt of attempts) {
    trace.add("recovery", "recovery_attempt", `状态恢复：${attempt.strategy}`, {
      strategy: attempt.strategy,
      status: attempt.status,
      error_code: attempt.errorCode,
      fidelity: attempt.compiled.fidelity
    });
  }
}

/** Record the upstream attempt result shared by every proxy route. */
export function traceUpstreamResult(
  trace: DecisionTraceCollector,
  result: { status: number; errorSummary: string | null; firstTokenMs: number | null },
  streamOutcome: string | null
): void {
  trace.add("upstream", "upstream_result",
    `上游 ${result.status}${result.errorSummary ? `：${traceErrorSummary(result.errorSummary)}` : ""}`, {
      status: result.status,
      stream_outcome: streamOutcome,
      first_token_ms: result.firstTokenMs,
      error: traceErrorSummary(result.errorSummary)
    });
}

/** Final outcome event shared by every proxy route. */
export function recordTraceResult(
  trace: DecisionTraceCollector,
  result: { status: number; streamOutcome: string | null; errorSummary: string | null },
  startedAt: number
): void {
  const completed = result.status >= 200 && result.status < 300 &&
    result.streamOutcome === "success" && result.errorSummary === null;
  trace.add(
    "result",
    completed ? "completed" : "failed",
    completed
      ? `完成 ${result.status}`
      : `失败 ${result.status}${result.errorSummary ? `：${traceErrorSummary(result.errorSummary)}` : ""}`,
    {
      status: result.status,
      stream_outcome: result.streamOutcome,
      error: traceErrorSummary(result.errorSummary),
      duration_ms: Math.max(0, Math.round(performance.now() - startedAt))
    }
  );
}

/** Tolerates legacy rows, corrupt JSON and unknown future stages. */
export function readDecisionTrace(value: unknown): RequestDecisionTrace | null {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.events)) return null;
  const events: DecisionTraceEvent[] = [];
  for (const raw of parsed.events.slice(0, MAX_DECISION_TRACE_EVENTS)) {
    if (!isRecord(raw)) continue;
    if (typeof raw.seq !== "number" || !Number.isFinite(raw.seq)) continue;
    if (typeof raw.at_ms !== "number" || !Number.isFinite(raw.at_ms)) continue;
    if (typeof raw.stage !== "string" || !DECISION_STAGES.has(raw.stage)) continue;
    if (typeof raw.outcome !== "string" || typeof raw.summary !== "string") continue;
    const event: DecisionTraceEvent = {
      seq: raw.seq,
      at_ms: Math.max(0, raw.at_ms),
      stage: raw.stage as DecisionStage,
      outcome: raw.outcome,
      summary: redactTraceText(raw.summary, MAX_SUMMARY_LENGTH)
    };
    if (isRecord(raw.detail)) {
      const detail: Record<string, string | number | boolean | null> = {};
      for (const [key, item] of Object.entries(raw.detail).slice(0, MAX_DETAIL_KEYS)) {
        if (typeof item === "string") detail[key] = redactTraceText(item, MAX_DETAIL_STRING_LENGTH);
        else if (typeof item === "number" && Number.isFinite(item)) detail[key] = item;
        else if (typeof item === "boolean" || item === null) detail[key] = item;
      }
      if (Object.keys(detail).length > 0) event.detail = detail;
    }
    events.push(event);
  }
  if (events.length === 0) return null;
  const dropped = typeof parsed.dropped_events === "number" && Number.isFinite(parsed.dropped_events)
    ? Math.max(0, Math.floor(parsed.dropped_events))
    : 0;
  return { version: 1, events, dropped_events: dropped };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
