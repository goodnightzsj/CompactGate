import { expect, it } from "vitest";
import { responsesCompactRequestToAnthropic, responsesRequestToAnthropic } from "../src/server/protocol-conversion.js";

it.each([responsesRequestToAnthropic, responsesCompactRequestToAnthropic])("keeps the caller's output cap with thinking: %s", convert => {
  const request = (limits: object, effort = "high") => JSON.parse(convert(Buffer.from(JSON.stringify({
    model: "synthetic", input: "hi", reasoning: { effort }, ...limits
  }))).toString());
  for (const [field, cap] of [["max_output_tokens", 128], ["max_tokens", 1024]] as const) {
    expect(() => request({ [field]: cap })).toThrowError(expect.objectContaining({ status: 422 }));
  }
  expect(request({ max_output_tokens: 1025 })).toMatchObject({ max_tokens: 1025, thinking: { budget_tokens: 1024 } });
  expect(request({ max_tokens: 3000 })).toMatchObject({ max_tokens: 3000, thinking: { budget_tokens: 1976 } });
  expect(() => request({ max_output_tokens: 0 })).toThrowError(expect.objectContaining({ status: 400 }));
  expect(request({ max_output_tokens: 128 }, "none")).toMatchObject({ max_tokens: 128 });
  expect(request({})).toMatchObject({ max_tokens: 9216, thinking: { budget_tokens: 8192 } });
});
