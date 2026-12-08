import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { completeZstdFrames, ZstdFrameChecker } from "../src/server/zstd-frames.js";
import { decodeEncodedBody } from "../src/server/usage-utils.js";
import { decodeContentBody } from "../src/server/content-coding.js";

const skip = Buffer.from("502a4d1802000000abcd", "hex");
const frames = [
  zstdCompressSync(Buffer.alloc(0)),
  zstdCompressSync("synthetic payload", { params: { [constants.ZSTD_c_checksumFlag]: 1 } }),
  zstdCompressSync("synthetic payload", { params: { [constants.ZSTD_c_contentSizeFlag]: 0 } }),
  Buffer.from("28b52ffd20021100006162", "hex"),
  Buffer.from("28b52ffd200a53000061", "hex"),
  skip,
  Buffer.from("502a4d1800000000", "hex")
];

it.each(frames)("checks every split and truncated prefix of a zstd frame %j", frame => {
  expect(() => zstdDecompressSync(frame)).not.toThrow();
  expect(completeZstdFrames(frame)).toBe(true);
  for (let split = 0; split < frame.length; split++) {
    const checker = new ZstdFrameChecker();
    checker.write(frame.subarray(0, split));
    expect(checker.complete()).toBe(false);
    checker.write(frame.subarray(split));
    expect(checker.complete()).toBe(true);
    expect(decodeEncodedBody(frame.subarray(0, split), "zstd", 1024)).toBeNull();
  }
});

it.each([1, 2, 3, 7, 1024])("accepts concatenated and skippable frames in %i-byte chunks", size => {
  const bytes = Buffer.concat(frames);
  const checker = new ZstdFrameChecker();
  for (let offset = 0; offset < bytes.length; offset += size) checker.write(bytes.subarray(offset, offset + size));
  expect(checker.complete()).toBe(true);
  expect(decodeEncodedBody(bytes, "zstd", 1024)).toEqual(Buffer.concat(frames.map(frame => zstdDecompressSync(frame))));
  checker.write(Buffer.from([0x28]));
  expect(checker.complete()).toBe(false);
});

it("skips large blocks without retaining their contents and lets zlib validate checksums", () => {
  const payload = Buffer.alloc(300_000);
  for (let index = 0; index < payload.length; index++) payload[index] = (index * 29 + (index >>> 8)) & 255;
  const encoded = zstdCompressSync(payload, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
  const checker = new ZstdFrameChecker();
  for (let offset = 0; offset < encoded.length; offset += 11) checker.write(encoded.subarray(offset, offset + 11));
  expect(checker.complete()).toBe(true);
  expect(decodeEncodedBody(encoded, "zstd", payload.length)).toEqual(payload);
  encoded[encoded.length - 1] ^= 0xff;
  expect(completeZstdFrames(encoded)).toBe(true);
  expect(decodeEncodedBody(encoded, "zstd", payload.length)).toBeNull();
});

it.each([Buffer.from("garbage"), Buffer.from("28b52ffd2000070000", "hex")])("rejects invalid framing %j", bytes => {
  expect(completeZstdFrames(bytes)).toBe(false);
  expect(decodeEncodedBody(bytes, "zstd", 1024)).toBeNull();
});

it("checks every frame's checksum and applies the decoded budget to their combined output", () => {
  const first = zstdCompressSync("12345");
  const second = zstdCompressSync("67890", { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
  const bytes = Buffer.concat([first, skip, second, frames[0]]);
  expect(decodeEncodedBody(bytes, "zstd", 10)?.toString()).toBe("1234567890");
  expect(() => decodeContentBody(bytes, "zstd", 9)).toThrow();
  expect(() => decodeContentBody(bytes, "zstd", 9, true)).toThrow();
  expect(() => decodeContentBody(bytes, "zstd", 5)).toThrow();
  second[second.length - 1] ^= 0xff;
  expect(decodeEncodedBody(Buffer.concat([first, second]), "zstd", 10)).toBeNull();
});

it.each(["", "x"])("does not retain a zlib slab per tiny frame: %j", async text => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--expose-gc", "--import", "tsx", "--input-type=module", "-e", String.raw`
      import assert from "node:assert/strict";
      import zlib from "node:zlib";
      const { decodeContentBody } = await import(process.argv[1]);
      const text = process.argv[2];
      const count = 10000;
      const body = Buffer.concat(Array(count).fill(zlib.zstdCompressSync(text)));
      global.gc();
      const before = process.memoryUsage().arrayBuffers;
      let peak = 0;
      const decompress = zlib.zstdDecompressSync;
      zlib.zstdDecompressSync = (...args) => {
        const result = decompress(...args);
        peak = Math.max(peak, process.memoryUsage().arrayBuffers - before);
        return result;
      };
      const decoded = decodeContentBody(body, "zstd", count);
      assert.equal(decoded.toString(), text.repeat(count));
      console.log(JSON.stringify({ peak }));
    `, new URL("../src/server/content-coding.ts", import.meta.url).href, text
  ]);
  // The broken path retains ~156 MiB for only 10 KiB of output; allow GC timing headroom.
  expect(JSON.parse(stdout).peak).toBeLessThan(64 * 1024 * 1024);
});
