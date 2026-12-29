import { describe, expect, it } from "vitest";
import {
  analyzeBodyText,
  findBodyMatches,
  formatJsonText,
  parseSseEvents
} from "../src/ui/logs/body-format.js";

describe("formatJsonText", () => {
  it("pretty-prints nested JSON while preserving exact numeric and string literals", () => {
    const raw = '{"id":12345678901234567890,"exp":1e1000,"neg":-0.0,"s":"a\\"b {x:1}","empty":{},"arr":[]}';
    expect(formatJsonText(raw)).toBe([
      "{",
      '  "id": 12345678901234567890,',
      '  "exp": 1e1000,',
      '  "neg": -0.0,',
      '  "s": "a\\"b {x:1}",',
      '  "empty": {},',
      '  "arr": []',
      "}"
    ].join("\n"));
  });

  it("handles arrays, nested containers, BOM input and custom indentation", () => {
    expect(formatJsonText('﻿ [1,{"a":[true,null]}]', "    ")).toBe([
      "[",
      "    1,",
      "    {",
      '        "a": [',
      "            true,",
      "            null",
      "        ]",
      "    }",
      "]"
    ].join("\n"));
  });

  it("returns null for empty or invalid JSON", () => {
    expect(formatJsonText("")).toBeNull();
    expect(formatJsonText("   ")).toBeNull();
    expect(formatJsonText("{")).toBeNull();
    expect(formatJsonText('{"a":1,}')).toBeNull();
    expect(formatJsonText("plain text")).toBeNull();
  });
});

describe("parseSseEvents", () => {
  it("parses CRLF frames, comments, multiline data and formatted JSON data", () => {
    const raw = [
      ": keep-alive",
      "event: response.output_text.delta",
      'data: {"delta":"hi","id":12345678901234567890}',
      "",
      "event: response.completed",
      'data: {"ok":true}',
      "",
      "data: [DONE]",
      "",
      "id: 7",
      "data: tail"
    ].join("\r\n");
    expect(parseSseEvents(raw)).toEqual([
      {
        event: "response.output_text.delta",
        id: null,
        data: '{"delta":"hi","id":12345678901234567890}',
        formattedData: '{\n  "delta": "hi",\n  "id": 12345678901234567890\n}'
      },
      { event: "response.completed", id: null, data: '{"ok":true}', formattedData: '{\n  "ok": true\n}' },
      { event: null, id: null, data: "[DONE]", formattedData: null },
      { event: null, id: "7", data: "tail", formattedData: null }
    ]);
  });

  it("returns null for plain text and JSON bodies", () => {
    expect(parseSseEvents("hello\nworld")).toBeNull();
    expect(parseSseEvents('{"data":"value"}')).toBeNull();
    expect(parseSseEvents(": only a comment")).toBeNull();
  });
});

describe("analyzeBodyText", () => {
  it("classifies JSON, SSE and plain text bodies", () => {
    expect(analyzeBodyText('{"a":1}')).toMatchObject({ kind: "json", events: [] });
    expect(analyzeBodyText("event: ping\ndata: 1\n\n")).toMatchObject({ kind: "sse" });
    expect(analyzeBodyText("plain text")).toEqual({ kind: "text", formattedJson: null, events: [] });
    expect(analyzeBodyText("null")).toEqual({ kind: "text", formattedJson: null, events: [] });
    expect(analyzeBodyText(null)).toEqual({ kind: "text", formattedJson: null, events: [] });
  });
});

describe("findBodyMatches", () => {
  it("finds literal case-insensitive matches and caps stored positions while keeping the total", () => {
    const result = findBodyMatches("Model model MODEL", "model", 2);
    expect(result.total).toBe(3);
    expect(result.matches).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 11 }
    ]);
  });

  it("treats regex metacharacters literally and ignores blank queries", () => {
    expect(findBodyMatches("a.b axb a.b", "a.b").total).toBe(2);
    expect(findBodyMatches("anything", "   ")).toEqual({ matches: [], total: 0 });
  });
});
