import { expect, it } from "vitest";
import { anthropicRequestToResponses, openAiResponseToAnthropic } from "../src/server/protocol-conversion.js";
import { createResponsesToAnthropicStream } from "../src/server/protocol-stream.js";
import { sseDataFrames } from "../src/server/sse-frames.js";

const reasoning = (state?: string, summary = "Summary.") => ({ type: "reasoning",
  summary: summary ? [{ type: "summary_text", text: summary }] : [], encrypted_content: state });
const close = (item: object, output_index = 0) => ({ type: "response.output_item.done", output_index, item });
const terminal = (...output: object[]) => ({ type: "response.completed", response: { status: "completed", output } });
const text = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Answer." }] };
const wire = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
function next(block: object) {
  const bytes = Buffer.from(JSON.stringify({ model: "fixture", messages: [{ role: "assistant", content: [block] }] }));
  return JSON.parse(anthropicRequestToResponses(bytes).toString()).input[0].encrypted_content;
}

it.each(["terminal-only", "late", "early", "redacted-only", "missing-from-final", "omitted-final-output"])(
  "replays one unchanged signature for %s provider state", async timing => {
    const final = reasoning("opaque", timing === "redacted-only" ? "" : "Summary.");
    const source = [ ...(timing === "terminal-only" ? [] : [close(timing === "late" ? reasoning() : final)]),
      timing === "omitted-final-output" ? terminal() : terminal(timing === "missing-from-final" ? reasoning() : final) ];
    const stream = createResponsesToAnthropicStream();
    stream.end(source.map(wire).join(""));
    let output = ""; for await (const chunk of stream) output += chunk;
    const events = sseDataFrames(output).map(s => JSON.parse(s));
    const signatures = events.flatMap(e => e.delta?.signature ?? []);
    const json = JSON.parse(openAiResponseToAnthropic(Buffer.from(JSON.stringify({ output: [final] })), 200).toString());
    if (timing === "redacted-only") {
      const opened = events.filter(e => e.type === "content_block_start").map(e => e.content_block);
      expect(opened).toEqual(json.content);
      expect(signatures).toEqual([]);
      expect(next(opened[0])).toBe("opaque");
    } else {
      expect(signatures).toEqual([json.content[0].signature]);
      expect(next({ type: "thinking", thinking: "Summary.", signature: signatures[0] })).toBe("opaque");
    }
    expect(events.at(-1).type).toBe("message_stop");
  }
);

it("does not invent a successful terminal for a pending signature when the source fails", async () => {
  const stream = createResponsesToAnthropicStream();
  stream.end(wire(close(reasoning())) + wire({ type: "error", error: { message: "Fixture failed." } }));
  let output = ""; for await (const chunk of stream) output += chunk;
  const events = sseDataFrames(output).map(s => JSON.parse(s));
  expect(events.at(-1)).toMatchObject({ type: "error", error: { message: "Fixture failed." } });
  expect(events.some(e => e.type === "message_stop" || e.delta?.signature)).toBe(false);
});

it.each(["late-after-text", "changed-cipher", "new-redacted-after-text", "same-after-text"])(
  "does not suppress, reopen, or reorder a closed block: %s", async scenario => {
    const stream = createResponsesToAnthropicStream();
    let output = "";
    stream.on("data", chunk => { output += chunk; });
    const ended = new Promise<void>((ok, no) => { stream.once("end", ok); stream.once("error", no); });
    const redacted = scenario === "new-redacted-after-text";
    stream.write(wire(close(reasoning(scenario === "changed-cipher" || scenario === "same-after-text" ? "first" : undefined, redacted ? "" : "Summary."))));
    stream.write(wire({ type: "response.output_text.delta", output_index: 1, delta: "Answer." }));
    const before = sseDataFrames(output).map(s => JSON.parse(s));
    expect(before.at(-1).delta.text).toBe("Answer.");
    if (!redacted) expect(before.filter(e => e.type.startsWith("content_block") && e.type !== "content_block_delta")
      .map(e => [e.type, e.index])).toEqual([["content_block_start", 0], ["content_block_stop", 0], ["content_block_start", 1]]);
    stream.end(wire(terminal(reasoning(scenario === "same-after-text" ? "first" : "new", redacted ? "" : "Summary."), text)));
    await ended;
    const events = sseDataFrames(output).map(s => JSON.parse(s));
    expect(events.at(-1).type).toBe(scenario === "same-after-text" ? "message_stop" : "error");
    expect(events.filter(e => e.type === "message_stop")).toHaveLength(scenario === "same-after-text" ? 1 : 0);
    expect(events.filter(e => e.delta?.signature)).toHaveLength(redacted ? 0 : 1);
  }
);
