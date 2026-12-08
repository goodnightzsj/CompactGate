import { constants, zstdCompressSync } from "node:zlib";
import { expect, it } from "vitest";
import { decodeBodyText, parseJsonRecord } from "../src/server/http-utils.js";
import { startApp } from "./helpers/server-test-utils.js";

const text = '{"enabled":false}';
const compress = (text: string) => zstdCompressSync(text, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
const complete = compress(text);
const corrupt = Buffer.from(complete);
corrupt[corrupt.length - 1] ^= 0xff;
const invalid = [
  ...[1, 2, 3, 4].map(missing => ({ name: `missing ${missing} checksum bytes`, body: complete.subarray(0, -missing) })),
  { name: "corrupt checksum", body: corrupt },
  { name: "corrupt trailing checksum", body: Buffer.concat([complete, corrupt]) },
  { name: "truncated trailing frame", body: Buffer.concat([complete, compress(" ").subarray(0, -4)]) },
  { name: "partial trailing magic", body: Buffer.concat([complete, Buffer.from([0x28])]) }
];

it.each(invalid)("rejects $name before parsing JSON", ({ body }) => {
  expect(decodeBodyText(body)).toBe("");
  expect(parseJsonRecord(body)).toBeNull();
});

it.each(invalid)("does not mutate administrative state with $name", async ({ body }) => {
  const app = await startApp();
  const response = await fetch(`${app.url}/api/client-identity`, {
    method: "POST", headers: { "content-type": "application/json", "content-encoding": "zstd" }, body
  });
  await response.text();
  const state = await (await fetch(`${app.url}/api/client-identity`)).json();
  expect(response.status).toBe(400);
  expect(state).toMatchObject({ enabled: true });
});

it.each([complete, Buffer.concat([compress('{"enabled":'), compress("false}")])])(
  "accepts complete checksummed request frames %j", async body => {
    expect(decodeBodyText(body)).toBe(text);
    expect(parseJsonRecord(body)).toEqual({ enabled: false });
    const app = await startApp();
    const response = await fetch(`${app.url}/api/client-identity`, {
      method: "POST", headers: { "content-type": "application/json", "content-encoding": "zstd" }, body
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ enabled: false });
    expect(await (await fetch(`${app.url}/api/client-identity`)).json()).toMatchObject({ enabled: false });
  });
