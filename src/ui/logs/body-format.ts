export type BodyKind = "json" | "sse" | "text";

export interface SseEvent {
  event: string | null;
  id: string | null;
  data: string;
  formattedData: string | null;
}

export interface BodyAnalysis {
  kind: BodyKind;
  formattedJson: string | null;
  events: SseEvent[];
}

export interface BodyMatch {
  start: number;
  end: number;
}

/**
 * Pretty-print a JSON body without round-tripping through JSON.parse values:
 * the scanner keeps every string and numeric literal exactly as written, so
 * large integer IDs and exponent forms survive formatting unchanged.
 */
export function formatJsonText(text: string, indent = "  "): string | null {
  const source = stripBom(text);
  if (source.trim().length === 0) return null;
  try {
    JSON.parse(source);
  } catch {
    return null;
  }

  let output = "";
  let depth = 0;
  let index = 0;
  const newline = () => `\n${indent.repeat(depth)}`;
  while (index < source.length) {
    const char = source[index];
    if (isJsonWhitespace(char)) {
      index += 1;
      continue;
    }
    if (char === '"') {
      const end = readJsonStringEnd(source, index);
      output += source.slice(index, end);
      index = end;
      continue;
    }
    if (char === "{" || char === "[") {
      const close = char === "{" ? "}" : "]";
      const next = nextNonWhitespace(source, index + 1);
      if (source[next] === close) {
        output += char + close;
        index = next + 1;
        continue;
      }
      output += char;
      depth += 1;
      output += newline();
      index += 1;
      continue;
    }
    if (char === "}" || char === "]") {
      depth = Math.max(0, depth - 1);
      output += newline() + char;
      index += 1;
      continue;
    }
    if (char === ",") {
      output += `,${newline()}`;
      index += 1;
      continue;
    }
    if (char === ":") {
      output += ": ";
      index += 1;
      continue;
    }
    let end = index;
    while (end < source.length && !isJsonTokenBreak(source[end])) end += 1;
    output += source.slice(index, end);
    index = end;
  }
  return output;
}

/**
 * Parse an SSE body into frames. Returns null when the text has no SSE field
 * lines, so plain text and JSON bodies never get misclassified as an event stream.
 */
export function parseSseEvents(text: string): SseEvent[] | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const events: SseEvent[] = [];
  let sawField = false;
  let eventName: string | null = null;
  let id: string | null = null;
  let dataLines: string[] = [];
  let hasData = false;

  const flush = () => {
    if (!hasData && eventName === null && id === null) return;
    const data = dataLines.join("\n");
    events.push({
      event: eventName,
      id,
      data,
      formattedData: data.length > 0 ? formatJsonText(data) : null
    });
    eventName = null;
    id = null;
    dataLines = [];
    hasData = false;
  };

  for (const line of lines) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const field = line.slice(0, colon);
    let value = line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") {
      eventName = value;
      sawField = true;
    } else if (field === "data") {
      dataLines.push(value);
      hasData = true;
      sawField = true;
    } else if (field === "id") {
      id = value;
      sawField = true;
    } else if (field === "retry") {
      sawField = true;
    }
  }
  flush();
  return sawField ? events : null;
}

export function analyzeBodyText(text: string | null): BodyAnalysis {
  if (text === null || text.length === 0) {
    return { kind: "text", formattedJson: null, events: [] };
  }
  const trimmed = stripBom(text).trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const formattedJson = formatJsonText(text);
    if (formattedJson !== null) return { kind: "json", formattedJson, events: [] };
  }
  const events = parseSseEvents(text);
  if (events !== null && events.length > 0) return { kind: "sse", formattedJson: null, events };
  return { kind: "text", formattedJson: null, events: [] };
}

/** Case-insensitive literal search; matches are capped for rendering but total is exact. */
export function findBodyMatches(
  text: string,
  query: string,
  limit = 200
): { matches: BodyMatch[]; total: number } {
  const needle = query.trim();
  if (needle.length === 0 || text.length === 0) return { matches: [], total: 0 };
  const pattern = new RegExp(escapeRegExp(needle), "gi");
  const matches: BodyMatch[] = [];
  let total = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    total += 1;
    if (matches.length < limit) matches.push({ start: match.index, end: match.index + match[0].length });
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
  return { matches, total };
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isJsonWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

function isJsonTokenBreak(char: string): boolean {
  return char === "," || char === "]" || char === "}" || char === ":" || isJsonWhitespace(char);
}

function nextNonWhitespace(text: string, start: number): number {
  let index = start;
  while (index < text.length && isJsonWhitespace(text[index])) index += 1;
  return index;
}

function readJsonStringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === '"') return index + 1;
    index += 1;
  }
  return text.length;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
