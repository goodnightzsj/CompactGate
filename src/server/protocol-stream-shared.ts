import { Duplex, Transform, type TransformCallback } from "node:stream";
import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { serializeAnthropicToolInput } from "./protocol-conversion.js";
import { isRecord, parseJsonRecord } from "./http-utils.js";
import { parseProtocolRecord } from "./protocol-json.js";
import type { UpstreamResponseTransform } from "./upstream-client.js";
import { DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES, MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES, UpstreamResponseLimitError } from "./upstream-response-buffer.js";
import { createSseFrameDecoder, sseFrameData } from "./sse-frames.js";

export interface StreamBlock {
  itemId: string;
  outputIndex: number;
  type: "text" | "thinking" | "redacted_thinking" | "tool_use";
  callId?: string;
  name?: string;
  arguments: string;
  text: string;
  signature: string;
  stopped?: boolean;
}

export interface AnthropicStreamBlock {
  blockIndex: number;
  outputIndex: number;
  contentIndex: number;
  type: "text" | "tool_use" | "reasoning";
  started: boolean;
  stopped: boolean;
  text: string;
  arguments: string;
  encryptedContent?: string;
  callId?: string;
  name?: string;
  customTool?: boolean;
  inputEmitted?: boolean;
  inputDone?: boolean;
  emittedArgumentsLength?: number;
  refusal?: boolean;
  summaryParts?: Map<number, { text: string; sent: number; done: boolean }>;
  summaryCursor?: number;
  rawParts?: Map<number, { text: string; sent: number; done: boolean }>;
  rawContent?: Array<{ type: "reasoning_text"; text: string }>;
}

export interface ChatStreamToolCall {
  outputIndex: number;
  itemId: string;
  callId: string;
  name: string;
  arguments: string;
  emittedArgumentsLength: number;
  started: boolean;
  done: boolean;
}


export function compactionJsonToSse(body: Buffer): Buffer {
  const response = parseJsonRecord(body);
  if (response?.error != null) {
    return Buffer.from(`event: error\ndata: ${JSON.stringify({ ...response, type: "error" })}\n\n`);
  }
  if (!response || !Array.isArray(response.output)) {
    return body;
  }
  const outputItem = response.output[0];
  // Without an item to emit, JSON.stringify drops the key and the frame is a
  // structurally invalid output_item.done. Pass the body through untouched so
  // the caller sees a plain response instead of a fake compaction.
  if (!isRecord(outputItem) || outputItem.type !== "compaction") {
    return body;
  }
  const responseId = typeof response.id === "string" ? response.id : `resp_${randomUUID()}`;
  const created = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item: outputItem },
    { type: "response.completed", response }
  ];
  return Buffer.from(created.map((event) => {
    const payload = { ...event, sequence_number: created.indexOf(event) };
    return `event: ${payload.type}\ndata: ${JSON.stringify({ ...payload, id: responseId })}\n\n`;
  }).join(""));
}


const MAX_REPAIR_OPEN_BLOCKS = 1024;

export function createAnthropicTerminatorRepairStream(): Transform {
  const openBlocks = new Set<number>();
  const toolInputs = new Map<number, { json: string; bytes: number }>();
  let bufferedToolBytes = 0;
  let repairable = true;
  let sawMessageStart = false;
  let sawError = false;
  let sawTool = false;
  let sawText = false;
  let stopReason: string | null = null;
  let sawMessageStop = false;
  let usage: Record<string, unknown> | null = null;

  function giveUpRepair(): void {
    repairable = false;
    openBlocks.clear();
    toolInputs.clear();
  }

  const observeFrame = (frame: string): void => {
    const data = sseFrameData(frame);
    if (!data) {
      return;
    }
    const event = parseProtocolRecord(data);
    if (!event || typeof event.type !== "string") {
      return;
    }
    if (event.type === "error") { sawError = true; return; }
    if (event.type === "message_stop") { sawMessageStop = true; return; }
    if (!repairable || sawMessageStop || sawError) return;
    if (event.type === "content_block_start") {
      // The original bytes still pass through when incomplete or excessive state rules out a synthetic success.
      if (typeof event.index !== "number" || openBlocks.has(event.index) || openBlocks.size >= MAX_REPAIR_OPEN_BLOCKS) return giveUpRepair();
      openBlocks.add(event.index);
      if (isRecord(event.content_block) && event.content_block.type === "text" &&
        typeof event.content_block.text === "string" && event.content_block.text.length > 0) sawText = true;
      if (isRecord(event.content_block) &&
        (event.content_block.type === "tool_use" || event.content_block.type === "server_tool_use")) {
        if (!isRecord(event.content_block.input)) return giveUpRepair();
        let input: string;
        try { input = serializeAnthropicToolInput(event.content_block.input, 502); }
        catch (error) {
          // Native bytes must survive a local serializer's depth limit.
          if (error instanceof RangeError) return giveUpRepair();
          throw error;
        }
        const json = input === "{}" ? "" : input;
        const bytes = Buffer.byteLength(json);
        bufferedToolBytes += bytes;
        if (bufferedToolBytes > DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES) return giveUpRepair();
        toolInputs.set(event.index, { json, bytes });
        sawTool = true;
      }
      return;
    }
    if (event.type === "content_block_delta" && isRecord(event.delta)) {
      if (event.delta.type === "text_delta" && typeof event.delta.text === "string" && event.delta.text.length > 0) sawText = true;
      if (event.delta.type === "input_json_delta") {
        const tool = typeof event.index === "number" ? toolInputs.get(event.index) : undefined;
        const part = event.delta.partial_json;
        if (!tool || typeof part !== "string") return giveUpRepair();
        const bytes = Buffer.byteLength(part);
        bufferedToolBytes += bytes;
        if (bufferedToolBytes > DEFAULT_MAX_BUFFERED_UPSTREAM_RESPONSE_BYTES) return giveUpRepair();
        tool.bytes += bytes;
        tool.json += part;
      }
      return;
    }
    if (event.type === "content_block_stop" && typeof event.index === "number") {
      openBlocks.delete(event.index);
      const tool = toolInputs.get(event.index);
      if (tool) {
        if (tool.json && !parseProtocolRecord(tool.json)) return giveUpRepair();
        bufferedToolBytes -= tool.bytes;
        toolInputs.delete(event.index);
      }
      return;
    }
    if (event.type === "message_start" && isRecord(event.message)) {
      sawMessageStart = true;
      if (isRecord(event.message.usage)) usage = event.message.usage;
      return;
    }
    if (event.type === "message_delta") {
      if (isRecord(event.delta) && typeof event.delta.stop_reason === "string") stopReason = event.delta.stop_reason;
      if (isRecord(event.usage)) {
        usage = event.usage;
      }
      return;
    }
  };

  const decoder = createSseFrameDecoder(observeFrame, bytes => {
    if (bytes > MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES) throw new UpstreamResponseLimitError();
  });

  return new Transform({
    transform(chunk: Buffer, _encoding, callback: TransformCallback) {
      try {
        decoder.write(chunk);
        callback(null, chunk);
      } catch (error) { callback(error as Error); }
    },
    flush(callback: TransformCallback) {
      let separator: string;
      try { separator = decoder.end(); }
      catch (error) { callback(error as Error); return; }
      if (sawMessageStop || sawError) {
        callback();
        return;
      }
      if (!repairable || !sawMessageStart || toolInputs.size > 0 || (stopReason === "tool_use" && !sawTool) ||
        (!stopReason && (sawTool || !sawText))) {
        callback(null, separator + sseFrame("error", { type: "error", error: {
          type: "api_error", message: "Upstream stream ended before a complete message or tool turn."
        } }));
        return;
      }
      let repaired = separator;
      for (const index of [...openBlocks].sort((left, right) => left - right)) {
        repaired += sseFrame("content_block_stop", { type: "content_block_stop", index });
      }
      if (!stopReason) {
        repaired += sseFrame("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          ...(usage ? { usage } : {})
        });
      }
      repaired += sseFrame("message_stop", { type: "message_stop" });
      callback(null, repaired);
    }
  });
}

export function sseFrame(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * Shared SSE reframing shell: decodes chunks, splits on blank-line frame
 * boundaries, joins each frame's `data:` lines, and hands non-empty payloads to
 * `onData`. `onFlush` runs after the final frame so converters can emit their
 * own stream-closed-early terminal event.
 */
export function createSseTransform(options: {
  onData: (data: string, transform: Transform) => void;
  onFlush: (transform: Transform) => void;
}): Transform {
  let inputBytes = 0;

  const convertFrame = (frame: string, transform: Transform): void => {
    const data = sseFrameData(frame);
    if (!data) {
      return;
    }
    options.onData(data, transform);
  };

  const decoder = createSseFrameDecoder(frame => convertFrame(frame, stream));
  const stream = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      inputBytes += chunk.byteLength;
      if (inputBytes > MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES) { callback(new UpstreamResponseLimitError()); return; }
      try {
        decoder.write(chunk);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
    flush(callback: TransformCallback) {
      try {
        decoder.end();
        options.onFlush(this);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    }
  });
  return stream;
}

/** Responses-protocol emitter: stamps a monotonic `sequence_number` per event. */
export function createSequencedEmitter(): (transform: Transform, event: string, payload: unknown) => void {
  let sequenceNumber = 0;
  return (transform, event, payload) => {
    const body = isRecord(payload) ? { ...payload, sequence_number: sequenceNumber++ } : payload;
    transform.push(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`);
  };
}

export function bufferedJsonTransform(
  status: number,
  responseHeaders: IncomingHttpHeaders,
  convert: (body: Buffer) => Buffer,
  streamProtocol: "openai" | "anthropic"
): UpstreamResponseTransform {
  const chunks: Buffer[] = [];
  let inputBytes = 0;
  const transform: UpstreamResponseTransform = {
    stream: new Transform({
      transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
        inputBytes += chunk.byteLength;
        if (inputBytes > MAX_COMPLETE_UPSTREAM_RESPONSE_BYTES) { callback(new UpstreamResponseLimitError()); return; }
        chunks.push(Buffer.from(chunk));
        callback();
      },
      flush(callback: TransformCallback) {
        const raw = Buffer.concat(chunks);
        try {
          this.push(convert(raw));
        } catch (error) {
          // The status line and headers are already on the wire by the time flush
          // runs, so failing the transform here destroyed the socket with zero
          // bytes written: the client saw a transport error ("fetch failed")
          // instead of the upstream's own message, and the log's error_summary
          // was overwritten with the converter's complaint. Every non-JSON error
          // body on a translated route took this path — an nginx HTML 502, a
          // plain-text gateway message, an empty body with a status code — which
          // is exactly when the operator most needs to see what the upstream said.
          this.push(untranslatableUpstreamBody(status, raw, responseHeaders, streamProtocol, error));
          // Reported out of band so the request is still recorded as a failure. A
          // 2xx whose body cannot be translated has nothing else marking it, and
          // failover reads a success as "this profile is healthy".
          transform.translationError = error instanceof Error
            ? `[compactgate] ${error.message}`
            : "[compactgate] Upstream response could not be translated.";
        }
        callback();
      }
    }),
    responseHeaders,
    streamProtocol
  };
  return transform;
}

/**
 * Response transform shared by the translated streaming routes: an SSE upstream
 * keeps streaming through `stream` (created only for SSE responses), anything
 * else is buffered and converted by `convert`.
 */
export function sseOrBufferedResponseTransform(
  status: number,
  headers: IncomingHttpHeaders,
  options: {
    streamProtocol: "openai" | "anthropic";
    stream: () => Duplex;
    convert: (body: Buffer) => Buffer;
  }
): UpstreamResponseTransform {
  ensureIdentityEncoding(headers);
  const responseHeaders = translatedHeaders(headers);
  const contentType = headerText(headers["content-type"]).toLowerCase();
  if (contentType.includes("text/event-stream")) {
    responseHeaders["content-type"] = "text/event-stream; charset=utf-8";
    return {
      stream: options.stream(),
      responseHeaders,
      streamProtocol: options.streamProtocol
    };
  }
  return bufferedJsonTransform(status, responseHeaders, options.convert, options.streamProtocol);
}

/**
 * A last-resort body in the protocol the client is expecting, carrying whatever
 * the upstream actually sent. Framed as SSE when the response already announced
 * a stream, because a bare JSON object mid-stream is no more parseable to the
 * client than a dropped socket.
 */
export function untranslatableUpstreamBody(
  status: number,
  raw: Buffer,
  responseHeaders: IncomingHttpHeaders,
  streamProtocol: "openai" | "anthropic",
  error: unknown
): Buffer {
  const detail = raw.toString("utf8").trim().replace(/\s+/g, " ").slice(0, 600);
  const reason = error instanceof Error ? error.message : "Upstream response could not be translated.";
  const message = `[compactgate] ${reason} Upstream returned HTTP ${status}${detail ? `: ${detail}` : " with an empty body"}`;
  const payload = streamProtocol === "anthropic"
    ? { type: "error", error: { type: "api_error", message } }
    : { error: { message, type: "upstream_error", code: null } };
  return headerText(responseHeaders["content-type"]).toLowerCase().includes("text/event-stream")
    ? Buffer.from(`event: error\ndata: ${JSON.stringify(payload)}\n\n`)
    : Buffer.from(JSON.stringify(payload));
}

export function composeTransforms(first: Transform, second: Transform): Duplex {
  first.pipe(second);
  return Duplex.from({ writable: first, readable: second });
}

export function ensureIdentityEncoding(headers: IncomingHttpHeaders): void {
  const contentEncoding = headerText(headers["content-encoding"]).trim().toLowerCase();
  if (contentEncoding && contentEncoding !== "identity") {
    throw new Error(`Translated upstream returned unsupported content-encoding: ${contentEncoding}.`);
  }
}

export function readIndex(value: unknown): number {
  return Number.isInteger(value) && (value as number) >= 0 ? value as number : 0;
}

export function nonNegativeStreamInteger(value: unknown): number | null {
  return Number.isInteger(value) && (value as number) >= 0 ? value as number : null;
}

export function translatedHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const next = { ...headers };
  delete next["content-length"];
  delete next["content-encoding"];
  delete next.etag;
  next["content-type"] = "application/json; charset=utf-8";
  return next;
}

export function headerText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(",") : value ?? "";
}
