import { zstdCompressSync } from "node:zlib";
import { expect, it } from "vitest";
import { normalizeCompactResponse } from "../src/server/compact-response-normalizer.js";
import { decodeContentBody } from "../src/server/content-coding.js";
import { decodeBodyText, looksLikeZstd, parseJsonRecord } from "../src/server/http-utils.js";
import { readResponseId } from "../src/server/primary-failover-result.js";
import { startApp, startUpstream } from "./helpers/server-test-utils.js";

const text = '{"enabled":false}';
const frame = zstdCompressSync(text);
const skip = Buffer.from("502a4d1802000000abcd", "hex");

it.each(Array.from({ length: 16 }, (_, index) => index))("recognizes skippable frame variant %s", (index) => {
  const prefix = Buffer.from(skip);
  prefix[0] += index;
  const bytes = Buffer.concat([prefix, frame]);
  expect(looksLikeZstd(bytes)).toBe(true);
  expect(decodeBodyText(bytes)).toBe(text);
});

it.each([Buffer.alloc(0), skip.subarray(0, 3), Buffer.from("602a4d18", "hex")])(
  "does not identify an unknown or incomplete magic as zstd: %j", (bytes) => {
    expect(looksLikeZstd(bytes)).toBe(false);
  }
);

it.each([skip.subarray(0, -1), Buffer.concat([skip, frame.subarray(0, -1)])])(
  "rejects incomplete skippable or data frames: %j", (bytes) => {
    expect(decodeBodyText(bytes)).toBe("");
    expect(parseJsonRecord(bytes)).toBeNull();
  }
);

it.each([false, true])("reads administrative JSON with leading skippable frame=%s", async (leading) => {
  const bytes = leading ? Buffer.concat([skip, frame]) : frame;
  expect(decodeContentBody(bytes, "zstd", 1024).toString()).toBe(text);
  expect(decodeBodyText(bytes)).toBe(text);
  expect(parseJsonRecord(bytes)).toEqual({ enabled: false });
  const app = await startApp();
  const response = await fetch(`${app.url}/api/client-identity`, {
    method: "POST", headers: { "content-type": "application/json", "content-encoding": "zstd" }, body: bytes
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ enabled: false });
});

it.each([false, true])("applies primary model mapping with leading skippable frame=%s", async (leading) => {
  let model: unknown;
  const upstream = await startUpstream(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    model = JSON.parse(decodeContentBody(
      Buffer.concat(chunks), String(req.headers["content-encoding"] ?? ""), 1024
    ).toString()).model;
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"id":"resp_synthetic","status":"completed","output":[]}');
  });
  const app = await startApp(upstream.url, undefined, { primary: { model_override: "synthetic-target" } });
  const encoded = zstdCompressSync('{"model":"synthetic-source","input":"hello"}');
  const response = await fetch(`${app.url}/v1/responses`, {
    method: "POST", headers: { "content-type": "application/json", "content-encoding": "zstd" },
    body: leading ? Buffer.concat([skip, encoded]) : encoded
  });
  await response.text();
  expect(response.status).toBe(200);
  expect(model).toBe("synthetic-target");
});

it("recognizes response IDs and compaction output without an encoding header", () => {
  const output = [{ type: "compaction", encrypted_content: "synthetic-summary" }];
  const responseBody = Buffer.concat([skip, zstdCompressSync(JSON.stringify({ id: "resp_synthetic", output }))]);
  expect(readResponseId({ status: 200, errorSummary: null, responseBody })).toBe("resp_synthetic");
  expect(normalizeCompactResponse({
    status: 200, responseBody, responseHeaders: {}, requestBody: Buffer.from("{}")
  })).toMatchObject({ normalized: false, bridgeOutput: output, responseItemCount: 1 });
});
