import { isRecord } from "../shared/records.js";
import { decimalKey, mapJsonNumbers } from "../shared/json-number-tokens.js";
import { decodeBodyText } from "./http-utils.js";

/** Keep arithmetic fields as Numbers; only opaque schemas and tool payloads carry wire numbers. */
export function parseProtocolJson(text: string, toolArguments = false): unknown {
  const parsed: unknown = JSON.parse(text);
  const literals: string[] = [];
  const indexed: unknown = JSON.parse(mapJsonNumbers(text, source => literals.push(source) - 1));
  const numbers = new WeakMap<object, Map<string, string>>();
  // JSON.parse's recursive reviver rejects depths that ordinary parsing and encoding support.
  const pending: Array<[unknown, unknown]> = [[parsed, indexed]];
  while (pending.length) {
    const [value, source] = pending.pop()!;
    if (typeof value !== "object" || value === null) continue;
    const fields = new Map<string, string>();
    for (const [key, item] of Object.entries(value)) {
      const original = (source as Record<string, unknown>)[key];
      if (typeof item === "number") fields.set(key, literals[original as number]);
      else if (typeof item === "object" && item !== null) pending.push([item, original]);
    }
    if (fields.size) numbers.set(value, fields);
  }
  const { rawJSON } = JSON as JSON & { rawJSON: (source: string) => unknown };
  function preserve(value: unknown): void {
    const pending = [value];
    while (pending.length) {
      const current = pending.pop();
      if (typeof current !== "object" || current === null) continue;
      for (const [key, item] of Object.entries(current)) {
        const source = numbers.get(current)?.get(key);
        if (source !== undefined) (current as Record<string, unknown>)[key] = rawJSON(source);
        else if (typeof item === "object" && item !== null) pending.push(item);
      }
    }
  }
  function objectPayload(value: unknown): void {
    // A scalar rawJSON wrapper would otherwise pass downstream object validation.
    if (isRecord(value)) preserve(value);
  }
  function tools(value: unknown): void {
    if (!Array.isArray(value)) return;
    for (const tool of value) if (isRecord(tool)) {
      objectPayload(tool.parameters);
      objectPayload(tool.input_schema);
      if (isRecord(tool.function)) objectPayload(tool.function.parameters);
    }
  }
  const records: unknown[] = [parsed];
  function record(value: unknown): void {
    if (!isRecord(value)) return;
    tools(value.tools);
    for (const key of ["text", "output_config"]) {
      const container = value[key];
      if (isRecord(container) && isRecord(container.format)) objectPayload(container.format.schema);
    }
    if (isRecord(value.response_format) && isRecord(value.response_format.json_schema)) {
      objectPayload(value.response_format.json_schema.schema);
    }
    if (value.type === "tool_use" || value.type === "custom_tool_call") objectPayload(value.input);
    if (value.type === "function_call" || value.type === "response.function_call_arguments.done") objectPayload(value.arguments);
    if (Array.isArray(value.tool_calls)) for (const call of value.tool_calls) {
      if (isRecord(call) && isRecord(call.function)) objectPayload(call.function.arguments);
    }
    // Persisted checkpoint windows and histories contain the same protocol items.
    for (const key of ["messages", "input", "output", "content", "window", "history"]) {
      if (Array.isArray(value[key])) for (const item of value[key]) records.push(item);
    }
    for (const key of ["response", "message", "content_block", "item"]) records.push(value[key]);
    if (Array.isArray(value.choices)) for (const choice of value.choices) {
      if (isRecord(choice)) records.push(choice.message, choice.delta);
    }
  }
  if (toolArguments) objectPayload(parsed);
  else while (records.length) record(records.pop());
  return parsed;
}

export function parseProtocolRecord(body: Buffer | string, preserveAllNumbers = false): Record<string, unknown> | null {
  try {
    const parsed = parseProtocolJson(typeof body === "string" ? body : decodeBodyText(body), preserveAllNumbers);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Object snapshots can spell the same number differently from already delivered JSON deltas. */
export function sameToolInput(left: string, right: string): boolean {
  if (left === right) return true;
  const numbers = new Map<string, number>();
  const parse = (text: string): unknown => {
    JSON.parse(text);
    return JSON.parse(mapJsonNumbers(text, source => {
      const key = decimalKey(source);
      if (!numbers.has(key)) numbers.set(key, numbers.size);
      return numbers.get(key)!;
    }));
  };
  try {
    const pending: Array<[unknown, unknown]> = [[parse(left), parse(right)]];
    while (pending.length) {
      const [a, b] = pending.pop()!;
      if (Object.is(a, b)) continue;
      if (typeof a !== "object" || a === null || typeof b !== "object" || b === null ||
        Array.isArray(a) !== Array.isArray(b)) return false;
      const keys = Object.keys(a);
      if (keys.length !== Object.keys(b).length) return false;
      for (const key of keys) {
        if (!Object.hasOwn(b, key)) return false;
        pending.push([(a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]]);
      }
    }
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}
