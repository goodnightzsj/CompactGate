import type { IncomingHttpHeaders } from "node:http";
import type { Writable } from "node:stream";
import { contentDecoder } from "./content-coding.js";
import { extractResponseModelFromText } from "./response-model.js";
import { normalizeMaxObservedStreamEventBytes } from "./upstream-response-buffer.js";
import { mergeUsage } from "./usage-merge.js";
import { extractUsageFromJsonText } from "./usage-record.js";
import { readJsonResponseId } from "./primary-failover-result.js";
import type { TokenUsageMetrics } from "./usage-types.js";
import { isRecord, readTrimmedString } from "../shared/records.js";
import type { GenerationSample } from "../shared/types.js";
import { readGenerationSample } from "../shared/generation-metrics.js";
import { SSE_LINE_ENDING } from "./sse-frames.js";
import { responseAccountFailure, responseFailureSummary } from "./usage-error.js";

export interface OpenAiStreamSummary {
  sawTerminalEvent: boolean;
  sawCompletedEvent: boolean;
  sawFailedEvent: boolean;
  sawIncompleteEvent: boolean;
  sawOutputEvent: boolean;
  sawDoneMarker: boolean;
  terminalEvent: string | null;
  eventCount: number;
  oversizedEventCount: number;
  decodeError: boolean;
  errorSummary: string | null;
  accountFailure?: "auth" | "quota" | null;
  responseModel: string | null;
  responseId?: string | null;
  usage: TokenUsageMetrics | null;
  generationSample?: GenerationSample | null;
}

export interface OpenAiStreamObserverOptions {
  maxEventBytes?: number;
  onTerminalEvent?: () => void;
  onEvent?: (name: string | null, record: Record<string, unknown> | null, data: string) => void;
  /** Only source observers receive this; transformed/buffered output has no source timing. */
  requestStartedAt?: number;
  sourceStreamProtocol?: "codex";
}

type StreamProtocol = "openai" | "anthropic" | "codex";

export interface OpenAiStreamObserverHandle {
  /** Pipe live compressed input with end:false; finish owns EOF versus cancellation. */
  readonly input?: Writable;
  observe(chunk: Buffer): void;
  snapshot(): OpenAiStreamSummary;
  abort(): void;
  finish(reason?: "eof" | "cancel"): Promise<OpenAiStreamSummary>;
}

export function createOpenAiStreamObserver(
  headers: IncomingHttpHeaders,
  options: OpenAiStreamObserverOptions = {}
): OpenAiStreamObserverHandle | null {
  return createProtocolStreamObserver(headers, options.sourceStreamProtocol ?? "openai", options);
}

export function createAnthropicStreamObserver(
  headers: IncomingHttpHeaders,
  options: OpenAiStreamObserverOptions = {}
): OpenAiStreamObserverHandle | null {
  return createProtocolStreamObserver(headers, "anthropic", options);
}

function createProtocolStreamObserver(
  headers: IncomingHttpHeaders,
  protocol: StreamProtocol,
  options: OpenAiStreamObserverOptions
): OpenAiStreamObserverHandle | null {
  const contentType = readHeader(headers["content-type"])?.toLowerCase() ?? "";
  if (!contentType.includes("text/event-stream")) {
    return null;
  }

  const observer = new OpenAiStreamObserver(
    protocol,
    normalizeMaxObservedStreamEventBytes(options.maxEventBytes),
    options.onTerminalEvent,
    options.requestStartedAt,
    options.onEvent
  );
  const contentEncoding = String(headers["content-encoding"] ?? "");
  try {
    const decoder = contentDecoder(contentEncoding, undefined, () => observer.markDecodeError());
    return decoder ? new CompressedOpenAiStreamObserver(observer, decoder) : observer;
  } catch {
    observer.markDecodeError();
    return { observe() {}, snapshot: () => observer.snapshot(), abort: () => observer.abort(), finish: () => observer.finish() };
  }
}

class OpenAiStreamObserver implements OpenAiStreamObserverHandle {
  private aborted = false;
  private pending = "";
  private pendingBytes = 0;
  private eventName: string | null = null;
  private dataLines: string[] = [];
  private retainedEventBytes = 0;
  private oversizedEvent = false;
  private discardingLine = false;
  private hasCompletedResponseModel = false;
  private firstOutputAt: number | null = null;
  private observedAt: number | null = null;
  private generationInvalid = false;
  private finalGenerationUsage: TokenUsageMetrics | null = null;
  private summary: OpenAiStreamSummary = {
    sawTerminalEvent: false,
    sawCompletedEvent: false,
    sawFailedEvent: false,
    sawIncompleteEvent: false,
    sawOutputEvent: false,
    sawDoneMarker: false,
    terminalEvent: null,
    eventCount: 0,
    oversizedEventCount: 0,
    decodeError: false,
    errorSummary: null,
    responseModel: null,
    usage: null,
    generationSample: null
  };

  constructor(
    private readonly protocol: StreamProtocol,
    private readonly maxEventBytes: number,
    private onTerminalEvent?: () => void,
    private readonly requestStartedAt?: number,
    private readonly onEvent?: OpenAiStreamObserverOptions["onEvent"]
  ) {}

  /**
   * Decoding per chunk split multi-byte characters across chunk boundaries into
   * replacement characters, garbling any observed text that straddled one. JSON
   * still parsed, so usage and terminal detection survived — the damage was to the
   * text CompactGate reports.
   */
  private readonly decoder = new TextDecoder();
  private readonly lineEnding = new RegExp(SSE_LINE_ENDING, "g");
  private skipLF = false;

  observe(chunk: Buffer): void {
    if (this.aborted) return;
    if (this.requestStartedAt !== undefined && !this.summary.sawTerminalEvent) this.observedAt = performance.now();
    const text = this.decoder.decode(chunk, { stream: true });
    if (!text) return;
    let offset = this.skipLF && text.startsWith("\n") ? 1 : 0;
    this.skipLF = false;

    while (offset < text.length) {
      this.lineEnding.lastIndex = offset;
      const newline = this.lineEnding.exec(text);
      const segment = text.slice(offset, newline ? newline.index : text.length);
      this.observeLineSegment(segment, newline !== null);
      offset = newline ? newline.index + newline[0].length : text.length;
      this.skipLF = offset === text.length && newline?.[0] === "\r";
    }
  }

  snapshot(): OpenAiStreamSummary {
    return { ...this.summary };
  }

  async finish(): Promise<OpenAiStreamSummary> {
    if (this.aborted) return this.snapshot();
    if (this.pending.length > 0) {
      this.observeLine(this.pending);
      this.pending = "";
      this.pendingBytes = 0;
    }
    this.flushEvent();
    return { ...this.summary };
  }

  abort(): void {
    this.aborted = true;
    this.pending = "";
    this.pendingBytes = 0;
    this.resetEvent();
  }

  markDecodeError(): void {
    if (this.aborted || this.summary.decodeError) return;
    this.summary.decodeError = true;
    this.summary.generationSample = null;
    this.generationInvalid = true;
    this.onEvent?.(null, null, "");
  }

  private observeLine(line: string): void {
    if (line === "") {
      this.flushEvent();
      return;
    }

    if (this.oversizedEvent || !this.retainEventLine(line)) {
      return;
    }

    if (line.startsWith("event:")) {
      this.eventName = line.slice("event:".length).trim();
      return;
    }

    if (line.startsWith("data:")) {
      this.dataLines.push(line.slice("data:".length).trimStart());
    }
  }

  private flushEvent(): void {
    if (this.oversizedEvent) {
      this.onEvent?.(this.eventName, null, "");
      if (this.eventName) {
        this.summary.eventCount += 1;
        this.recordEvent(this.normalizeEventType(this.eventName), null, "");
        this.notifyTerminal();
      }
      this.resetEvent();
      return;
    }

    if (!this.eventName && this.dataLines.length === 0) {
      this.resetEvent();
      return;
    }

    this.summary.eventCount += 1;
    const data = this.dataLines.join("\n").trim();
    const record = this.readEventRecord(data);
    this.onEvent?.(this.eventName, record, data);
    const eventType = typeof record?.type === "string" ? record.type : null;
    const wasTerminal = this.summary.sawTerminalEvent;
    if (!wasTerminal && this.eventName && eventType && this.eventName !== eventType) this.generationInvalid = true;
    const normalizedName = this.normalizeEventType(this.eventName);
    const normalizedType = this.normalizeEventType(eventType);
    const isCompletion = this.protocol === "anthropic" ? isAnthropicCompletedEvent : isOpenAiCompletedEvent;
    if ((isCompletion(normalizedName) || isCompletion(normalizedType)) &&
      (!record || normalizedName && normalizedType && normalizedName !== normalizedType)) {
      this.recordMetadata(data, false);
      this.summary.sawTerminalEvent = true;
      this.summary.sawFailedEvent = true;
      this.summary.terminalEvent = "error";
      this.summary.errorSummary ??= "Upstream completion event contained invalid JSON or conflicting event types.";
      this.summary.generationSample = null;
      this.generationInvalid = true;
      this.notifyTerminal();
      this.resetEvent();
      return;
    }
    this.recordEvent(normalizedName, normalizedType, data);
    if (!wasTerminal) this.recordGeneration(record, normalizedType ?? normalizedName, data);
    this.notifyTerminal();

    this.eventName = null;
    this.dataLines = [];
    this.retainedEventBytes = 0;
  }

  private notifyTerminal(): void {
    if (!this.summary.sawTerminalEvent) return;
    this.onTerminalEvent?.();
    this.onTerminalEvent = undefined;
  }

  private normalizeEventType(type: string | null): string | null {
    return this.protocol === "codex" && type === "response.done" ? "response.completed" : type;
  }

  private recordEvent(eventName: string | null, eventType: string | null, data: string): void {
    this.recordMetadata(data, eventName === "response.completed" || eventType === "response.completed");
    const record = this.readEventRecord(data);
    if (record) this.summary.accountFailure ??= responseAccountFailure({ ...record, type: eventType ?? eventName });

    if (this.protocol === "anthropic") {
      this.recordAnthropicEvent(eventName, eventType, data);
      return;
    }

    if (record?.error != null) {
      this.summary.sawTerminalEvent = true;
      this.summary.sawFailedEvent = true;
      this.summary.terminalEvent = "error";
      this.summary.errorSummary ??= responseFailureSummary(record);
      this.summary.generationSample = null;
    }

    if (data === "[DONE]") {
      this.summary.sawDoneMarker = true;
      this.summary.sawTerminalEvent = true;
      if (!this.summary.sawFailedEvent && !this.summary.sawIncompleteEvent) this.summary.terminalEvent = "[DONE]";
    }

    if (isOpenAiTerminalEvent(eventName) || isOpenAiTerminalEvent(eventType)) {
      this.summary.sawTerminalEvent = true;
      this.summary.terminalEvent = terminalEventName(
        eventName,
        eventType,
        isOpenAiTerminalEvent
      );
    }
    if (isOpenAiCompletedEvent(eventName) || isOpenAiCompletedEvent(eventType)) {
      const record = this.readEventRecord(data);
      const response = isRecord(record?.response) ? record.response : record;
      const failure = responseFailureSummary(response) ?? (response?.status != null && response.status !== "completed"
        ? `Upstream completion event declared a non-completed status: ${typeof response.status === "string" ? response.status.slice(0, 80) : "invalid"}.` : null);
      if (failure) {
        this.summary.errorSummary ??= failure;
        if (response?.status === "incomplete") this.summary.sawIncompleteEvent = true;
        else this.summary.sawFailedEvent = true;
        this.summary.generationSample = null;
      } else {
        this.summary.sawCompletedEvent = true;
      }
    }
    if (isOpenAiFailedEvent(eventName) || isOpenAiFailedEvent(eventType)) {
      this.summary.sawFailedEvent = true;
      this.summary.errorSummary ??= responseFailureSummary(this.readEventRecord(data));
      this.summary.generationSample = null;
    }
    if (isOpenAiIncompleteEvent(eventName) || isOpenAiIncompleteEvent(eventType)) {
      this.summary.sawIncompleteEvent = true;
      this.summary.errorSummary ??= responseFailureSummary(this.readEventRecord(data));
      this.summary.generationSample = null;
    }
    if (isOpenAiOutputEvent(eventName) || isOpenAiOutputEvent(eventType) || hasOpenAiOutputPayload(data)) {
      this.summary.sawOutputEvent = true;
    }
  }

  private recordAnthropicEvent(
    eventName: string | null,
    eventType: string | null,
    data: string
  ): void {
    if (isAnthropicCompletedEvent(eventName) || isAnthropicCompletedEvent(eventType)) {
      this.summary.sawTerminalEvent = true;
      this.summary.sawCompletedEvent = true;
      this.summary.terminalEvent = terminalEventName(
        eventName,
        eventType,
        isAnthropicCompletedEvent
      );
    }

    if (isAnthropicErrorEvent(eventName) || isAnthropicErrorEvent(eventType)) {
      this.summary.sawTerminalEvent = true;
      this.summary.sawFailedEvent = true;
      this.summary.terminalEvent = terminalEventName(
        eventName,
        eventType,
        isAnthropicErrorEvent
      );
      this.summary.errorSummary ??= extractAnthropicErrorSummary(data);
    }

    if (isAnthropicOutputEvent(eventName) || isAnthropicOutputEvent(eventType)) {
      this.summary.sawOutputEvent = true;
    }
  }

  private recordMetadata(data: string, completed: boolean): void {
    if (!data || data === "[DONE]") {
      return;
    }

    this.summary.responseId ??= readJsonResponseId(data);

    const usage = extractUsageFromJsonText(data);
    if (usage) {
      this.summary.usage = mergeUsage(this.summary.usage, usage);
    }

    // Match full-response extraction: completed declaration wins; otherwise
    // keep the latest observed declaration, including failed/incomplete streams.
    if (!this.hasCompletedResponseModel) {
      const model = extractResponseModelFromText(data);
      if (model) {
        this.summary.responseModel = model;
        this.hasCompletedResponseModel = completed;
      }
    }
  }

  private recordGeneration(record: Record<string, unknown> | null, type: string | null, data: string): void {
    if (this.requestStartedAt === undefined || this.observedAt === null || this.generationInvalid) return;
    if (!data) return;
    if (!record && data !== "[DONE]") {
      this.generationInvalid = true;
      return;
    }
    if (this.firstOutputAt === null && record && hasGenerationOutput(this.protocol, type, record)) {
      this.firstOutputAt = this.observedAt;
    }
    const choices = this.protocol === "openai" && !type?.startsWith("response.") && Array.isArray(record?.choices)
      ? record.choices : null;
    const chatUsageTail = choices?.every(choice => isRecord(choice) && readTrimmedString(choice.finish_reason) !== null);
    // A usage-only chunk wasn't the tail if more choices generate output after it.
    if (this.finalGenerationUsage && choices?.length && (!chatUsageTail || hasGenerationOutput(this.protocol, type, record!))) {
      this.finalGenerationUsage = null;
    }
    const finalUsageEvent = this.protocol === "anthropic"
      ? type === "message_delta" || type === "message_stop"
      : type === "response.completed" || chatUsageTail;
    if (finalUsageEvent) {
      const usage = extractUsageFromJsonText(data);
      if (usage) this.finalGenerationUsage = mergeUsage(this.finalGenerationUsage, usage);
    }
    if (!this.summary.sawTerminalEvent || this.summary.sawFailedEvent || this.summary.sawIncompleteEvent) return;
    const output = this.finalGenerationUsage?.outputTokens;
    if (this.firstOutputAt === null) return;
    this.summary.generationSample = readGenerationSample({
      first_output_ms: this.firstOutputAt - this.requestStartedAt,
      duration_ms: this.observedAt - this.firstOutputAt,
      output_tokens: output
    });
  }

  private readEventRecord(data: string): Record<string, unknown> | null {
    if (!data || data === "[DONE]") {
      return null;
    }

    try {
      const parsed = JSON.parse(data) as unknown;
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private observeLineSegment(segment: string, lineComplete: boolean): void {
    if (!this.discardingLine) {
      this.appendPendingSegment(segment);
    }

    if (!lineComplete) {
      return;
    }

    if (this.discardingLine) {
      this.discardingLine = false;
      this.pending = "";
      this.pendingBytes = 0;
      return;
    }

    const line = this.pending;
    this.pending = "";
    this.pendingBytes = 0;
    this.observeLine(line);
  }

  private appendPendingSegment(segment: string): void {
    if (segment.length === 0) {
      return;
    }

    // UTF-8 decoding preserves code points, so count each segment without rescanning the growing line.
    const nextBytes = this.pendingBytes + Buffer.byteLength(segment, "utf8");
    if (this.retainedEventBytes + nextBytes > this.maxEventBytes) {
      this.markEventOversized();
      this.discardingLine = true;
      return;
    }

    this.pending += segment;
    this.pendingBytes = nextBytes;
  }

  private retainEventLine(line: string): boolean {
    const nextBytes = this.retainedEventBytes + Buffer.byteLength(line, "utf8");
    if (nextBytes > this.maxEventBytes) {
      this.markEventOversized();
      return false;
    }

    this.retainedEventBytes = nextBytes;
    return true;
  }

  private markEventOversized(): void {
    this.pending = "";
    this.pendingBytes = 0;
    this.dataLines = [];
    this.retainedEventBytes = 0;
    if (!this.oversizedEvent) {
      this.summary.oversizedEventCount += 1;
      // Missing payload may contain newer usage; an earlier count is not final.
      if (!this.summary.sawTerminalEvent) {
        this.summary.usage = null;
        this.generationInvalid = true;
      }
    }
    this.oversizedEvent = true;
  }

  private resetEvent(): void {
    this.eventName = null;
    this.dataLines = [];
    this.retainedEventBytes = 0;
    this.oversizedEvent = false;
  }
}

/** Unlike the broad output-presence heuristic, timing requires a known, non-empty output. */
function hasGenerationOutput(protocol: StreamProtocol, type: string | null, record: Record<string, unknown>): boolean {
  const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.length > 0;
  if (protocol === "anthropic") {
    const delta = record.delta;
    if (type === "content_block_delta" && isRecord(delta)) {
      return (delta.type === "text_delta" && nonEmpty(delta.text)) ||
        (delta.type === "thinking_delta" && nonEmpty(delta.thinking)) ||
        (delta.type === "input_json_delta" && nonEmpty(delta.partial_json));
    }
    const block = record.content_block;
    return type === "content_block_start" && isRecord(block) && (
      (block.type === "text" && nonEmpty(block.text)) ||
      (block.type === "thinking" && nonEmpty(block.thinking)) ||
      (block.type === "tool_use" && nonEmpty(block.name))
    );
  }
  if (["response.output_text.delta", "response.refusal.delta", "response.reasoning_summary_text.delta", "response.reasoning_text.delta",
    "response.reasoning.delta", "response.function_call_arguments.delta", "response.custom_tool_call_input.delta"].includes(type ?? "")) {
    return nonEmpty(record.delta);
  }
  const item = record.item;
  if (type === "response.output_item.added" && isRecord(item) &&
    (item.type === "function_call" || item.type === "custom_tool_call")) {
    return nonEmpty(item.name) || nonEmpty(item.arguments) || nonEmpty(item.input);
  }
  return Array.isArray(record.choices) && record.choices.some((choice: unknown) => {
    if (!isRecord(choice) || !isRecord(choice.delta)) return false;
    const delta = choice.delta;
    return nonEmpty(delta.content) || nonEmpty(delta.refusal) || nonEmpty(delta.reasoning_content) ||
      (Array.isArray(delta.tool_calls) && delta.tool_calls.some((call: unknown) =>
        isRecord(call) && isRecord(call.function) && (nonEmpty(call.function.name) || nonEmpty(call.function.arguments))));
  });
}

class CompressedOpenAiStreamObserver implements OpenAiStreamObserverHandle {
  private readonly completion: Promise<void>;

  get input(): Writable { return this.decoding.stream; }

  constructor(
    private readonly observer: OpenAiStreamObserver,
    private readonly decoding: NonNullable<ReturnType<typeof contentDecoder>>
  ) {
    this.decoding.stream.on("data", (chunk: Buffer) => this.observer.observe(chunk));
    this.completion = new Promise((resolve) => {
      this.decoding.stream.once("end", resolve);
      this.decoding.stream.once("close", resolve);
      this.decoding.stream.once("error", () => {
        this.observer.markDecodeError();
        resolve();
      });
    });
  }

  observe(chunk: Buffer): void {
    if (!this.decoding.stream.destroyed) this.decoding.stream.write(chunk);
  }

  snapshot(): OpenAiStreamSummary {
    return this.observer.snapshot();
  }

  abort(): void {
    this.observer.abort();
    this.decoding.stream.destroy();
  }

  async finish(reason: "eof" | "cancel" = "eof"): Promise<OpenAiStreamSummary> {
    if (reason === "cancel") this.decoding.cancel();
    else this.decoding.stream.end();
    await this.completion;
    return this.observer.finish();
  }
}

function isAnthropicCompletedEvent(type: string | null): boolean {
  return type === "message_stop";
}

function isAnthropicErrorEvent(type: string | null): boolean {
  return type === "error";
}

function isAnthropicOutputEvent(type: string | null): boolean {
  return type === "content_block_start" || type === "content_block_delta";
}

function isOpenAiTerminalEvent(type: string | null): boolean {
  return type === "response.completed" || isOpenAiFailedEvent(type) || type === "response.incomplete";
}

function isOpenAiCompletedEvent(type: string | null): boolean {
  return type === "response.completed";
}

function isOpenAiFailedEvent(type: string | null): boolean {
  return type === "response.failed" || type === "error";
}

function isOpenAiIncompleteEvent(type: string | null): boolean {
  return type === "response.incomplete";
}

function isOpenAiOutputEvent(type: string | null): boolean {
  if (!type) {
    return false;
  }

  return (
    type === "response.output_text.delta" ||
    type === "response.output_item.done" ||
    type === "response.reasoning_summary_text.delta" ||
    type === "response.reasoning_summary_part.added" ||
    type === "response.reasoning_text.delta" ||
    type === "response.reasoning.delta" ||
    type.endsWith(".delta")
  );
}

function hasOpenAiOutputPayload(data: string): boolean {
  if (!data || data === "[DONE]") {
    return false;
  }

  try {
    const parsed = JSON.parse(data) as unknown;
    if (!isRecord(parsed)) {
      return false;
    }

    const delta = parsed.delta;
    if (typeof delta === "string" && delta.length > 0) {
      return true;
    }

    if (Array.isArray(parsed.output) && parsed.output.length > 0) {
      return true;
    }

    const response = parsed.response;
    return isRecord(response) && Array.isArray(response.output) && response.output.length > 0;
  } catch {
    return false;
  }
}

function extractAnthropicErrorSummary(data: string): string | null {
  if (!data) {
    return null;
  }

  try {
    const parsed = JSON.parse(data) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.error)) {
      return null;
    }

    const message = readTrimmedString(parsed.error.message);
    const qualifier = readTrimmedString(parsed.error.type) ?? readTrimmedString(parsed.error.code);
    const summary = message && qualifier && !message.includes(qualifier)
      ? `${message} (${qualifier})`
      : message ?? qualifier;
    if (!summary) {
      return null;
    }

    return summary.length > 240 ? `${summary.slice(0, 237)}...` : summary;
  } catch {
    return null;
  }
}

function terminalEventName(
  eventName: string | null,
  eventType: string | null,
  isTerminal: (value: string | null) => boolean
): string | null {
  return isTerminal(eventName) ? eventName : eventType;
}

function readHeader(value: IncomingHttpHeaders[string]): string | null {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }

  return value ?? null;
}
