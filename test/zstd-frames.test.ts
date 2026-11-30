import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { expect, it } from "vitest";
import { completeZstdFrames, ZstdFrameChecker } from "../src/server/zstd-frames.js";
import { decodeEncodedBody } from "../src/server/usage-utils.js";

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
  expect(decodeEncodedBody(bytes, "zstd", 1024)).toEqual(zstdDecompressSync(bytes));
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
