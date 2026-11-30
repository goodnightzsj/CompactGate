import { mapJsonNumbers } from "../shared/json-number-tokens.js";
import { decodeBodyText } from "./http-utils.js";

/** Model/thinking edits leave numeric fields at their original paths. Keep their wire literals
 * separately from the ordinary JS numbers used by routing and thinking-budget validation. */
export function serializeModelRewrite(raw: Buffer, updated: Record<string, unknown>): Buffer {
  const numbers: string[] = [];
  const indexedText = mapJsonNumbers(decodeBodyText(raw), source => numbers.push(source) - 1);
  if (!numbers.length) return Buffer.from(JSON.stringify(updated));
  const indexed = JSON.parse(indexedText) as object;
  const parents = new WeakMap<object, Record<string, unknown>>();
  // Node >=22.15 provides rawJSON; unlike the server, browser capture comparison does not require it.
  const { rawJSON } = JSON as JSON & { rawJSON: (source: string) => unknown };
  return Buffer.from(JSON.stringify(updated, function (key, value: unknown) {
    const parent = parents.get(this);
    const original = parent && Object.hasOwn(parent, key) ? parent[key] : value === updated ? indexed : undefined;
    if (typeof value === "object" && value !== null && typeof original === "object" && original !== null) {
      parents.set(value, original as Record<string, unknown>);
    } else if (typeof value === "number" && typeof original === "number" && Object.is(value, Number(numbers[original]))) {
      return rawJSON(numbers[original]!);
    }
    return value;
  }));
}
