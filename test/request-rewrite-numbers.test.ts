import { expect, it } from "vitest";
import { stripClaudeToolReferenceBlocks } from "../src/server/claude-models.js";
import { stripResponsesInputItemIds } from "../src/server/host-quirks.js";

it.each([0, 1, 2, null])("preserves numbers in siblings moved by tool reference stripping at %s", referenceIndex => {
  const values = "[9007199254740993,0.1234567890123456789,1e400,1e-400,-0]";
  const content = [
    `{"type":"text","text":"first","metadata":{"values":${values}}}`,
    '{"type":"text","text":"second","metadata":{"record_id":9007199254740992}}'
  ];
  if (referenceIndex !== null) content.splice(referenceIndex, 0,
    '{"type":"tool_reference","tool_name":"lookup","metadata":{"values":[9007199254740992]}}');
  const source = Buffer.from(`{"model":"synthetic","max_tokens":1024,"messages":[{"role":"user","content":[{"type":"tool_result","tool_use_id":"call","content":[${content.join(",")}]}]}]}`);
  const actual = stripClaudeToolReferenceBlocks(source);
  expect(actual.toString()).toContain(`"values":${values}`);
  expect(actual.toString()).toContain('"record_id":9007199254740992');
  expect(JSON.parse(actual.toString()).max_tokens).toBe(1024);
  if (referenceIndex === null) expect(actual).toBe(source);
  else expect(JSON.parse(actual.toString()).messages[0].content[0].content.map((item: { text: string }) => item.text))
    .toEqual(["first", "second", "lookup"]);
});

for (const literal of ["9007199254740991", "9007199254740993"]) it.each([false, true])(
  `preserves client constraints while stripping tool references (${literal}, strip=%s)`, strip => {
    const content = strip ? '{"type":"tool_reference","tool_name":"lookup_record"}' : '{"type":"text","text":"lookup_record"}';
    const input = Buffer.from(`{"model":"synthetic","max_tokens":1024,"messages":[{"role":"user","content":"Find the record lookup tool."},{"role":"assistant","content":[{"type":"tool_use","id":"call_synthetic","name":"discover","input":{}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"call_synthetic","content":[${content}]}]}],"tools":[{"name":"discover","input_schema":{"type":"object","properties":{}}},{"name":"lookup_record","input_schema":{"type":"object","properties":{"id":{"type":"integer","enum":[${literal}]}}}}]}`);
    const actual = stripClaudeToolReferenceBlocks(input).toString();
    expect(actual).toContain(`"enum":[${literal}]`);
    if (strip) expect(actual).not.toContain('"type":"tool_reference"');
  });

for (const literal of ["9007199254740991", "9007199254740993"]) it.each([false, true])(
  `preserves client constraints while stripping replay IDs (${literal}, strip=%s)`, strip => {
    const identity = strip ? ',"id":"msg_synthetic"' : "";
    const input = Buffer.from(`{"model":"synthetic","store":false,"input":[{"type":"message"${identity},"role":"user","content":"Look up this record."}],"tools":[{"type":"function","name":"lookup_record","parameters":{"type":"object","properties":{"id":{"type":"integer","enum":[${literal}]}}}}]}`);
    const actual = stripResponsesInputItemIds(input).toString();
    expect(actual).toContain(`"enum":[${literal}]`);
    if (strip) expect(actual).not.toContain('"id":"msg_synthetic"');
  });
