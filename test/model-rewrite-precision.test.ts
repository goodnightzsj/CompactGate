import { describe, expect, it } from "vitest";
import { rewriteClaudeModelBody } from "../src/server/claude-models.js";
import { DEFAULT_CONFIG } from "../src/server/config.js";
import { rewriteCompactBody, rewritePrimaryBody } from "../src/server/routing.js";

const values = "[9007199254740993,9007199254740991,0.1234567890123456789,1e400,1e-400,-0]";
const input = Buffer.from('{"model":"source","tools":[{"parameters":{"enum":' + values + '}}],"text":"a quoted \\"9007199254740993\\""}');
const config = { ...DEFAULT_CONFIG, primary: { ...DEFAULT_CONFIG.primary, model_override: "target", reasoning_effort: "high" as const } };

describe("surgical model rewrites", () => {
  it.each([
    () => rewritePrimaryBody(input, config).body,
    () => rewriteCompactBody(input, config).body,
    () => rewriteClaudeModelBody(input, "target")
  ])("preserves unrelated raw numeric constraints during model selection", rewrite => {
    const result = rewrite().toString();
    expect(JSON.parse(result).model).not.toBe("source");
    expect(result).toContain(values);
    expect(JSON.parse(result).text).toBe('a quoted "9007199254740993"');
  });
});
