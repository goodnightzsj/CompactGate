import { Duplex, PassThrough, type Transform } from "node:stream";
import zlib from "node:zlib";
import { completeZstdFrames, ZstdFrameChecker } from "./zstd-frames.js";

function decodingOrder(header: string): string[] {
  if (!header.trim()) return [];
  const members = header.toLowerCase().split(",").map(s => s.trim());
  // Ignore empty HTTP list members within the same bound as real coding layers.
  const layers = members.filter(s => s && s !== "identity").reverse();
  if (members.filter(s => !s).length > 8 || layers.length > 8 || layers.some(s => !["gzip", "x-gzip", "br", "deflate", "zstd"].includes(s))) {
    throw new Error("Unsupported content-encoding chain.");
  }
  return layers;
}

export function decodeContentBody(bytes: Buffer, encoding: string, maxOutputLength: number, salvage = false): Buffer {
  for (const layer of decodingOrder(encoding)) {
    const decode = layer === "br" ? zlib.brotliDecompressSync : layer === "deflate" ? zlib.inflateSync :
      layer === "zstd" ? zlib.zstdDecompressSync : zlib.gunzipSync;
    try {
      bytes = layer === "zstd" ? decodeZstdFrames(bytes, maxOutputLength) : decode(bytes, { maxOutputLength });
    } catch (error) {
      if (!salvage || (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw error;
      const prefix = decode(bytes, { maxOutputLength, finishFlush: layer === "br" ?
        zlib.constants.BROTLI_OPERATION_FLUSH : zlib.constants.Z_SYNC_FLUSH });
      if (!prefix.length) throw error;
      bytes = prefix;
    }
  }
  return bytes;
}

function decodeZstdFrames(bytes: Buffer, maxOutputLength: number): Buffer {
  if (!completeZstdFrames(bytes)) throw new Error("Incomplete zstd response frame.");
  const chunks: Buffer[] = [];
  let total = 0;
  while (bytes.length) {
    // Node 22 can stop at the first frame; info exposes the consumed input through bytesWritten.
    const decoded = zlib.zstdDecompressSync(bytes, {
      maxOutputLength: Math.max(1, maxOutputLength - total), info: true
    }) as unknown as { buffer: Buffer; engine: zlib.ZstdDecompress };
    total += decoded.buffer.length;
    if (total > maxOutputLength) {
      throw Object.assign(new RangeError("Decoded zstd body exceeds the output limit."), { code: "ERR_BUFFER_TOO_LARGE" });
    }
    // Small frames otherwise retain a full zlib output slab each until concatenation.
    if (decoded.buffer.length) chunks.push(decoded.buffer.length < decoded.buffer.buffer.byteLength
      ? Buffer.from(decoded.buffer) : decoded.buffer);
    bytes = bytes.subarray(decoded.engine.bytesWritten);
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

/** Cancel drains already accepted bytes at each layer without manufacturing an EOF. */
export function contentDecoder(encoding: string, destination?: Transform, onFailure?: () => void) {
  const layers = decodingOrder(encoding);
  if (!layers.length) return null;
  const output = destination ?? new PassThrough();
  const input = new PassThrough();
  const stream = Duplex.from({ writable: input, readable: output });
  function fail(error: Error) { onFailure?.(); stream.destroy(error); }
  const decoders: Duplex[] = [];
  let cancelled = false;
  let source: Duplex = input;
  for (const layer of layers) {
    const decoder = layer === "br" ? zlib.createBrotliDecompress() : layer === "deflate" ? zlib.createInflate() :
      layer === "zstd" ? zlib.createZstdDecompress() : zlib.createGunzip();
    const frames = layer === "zstd" ? new ZstdFrameChecker() : null;
    if (frames) {
      // Node 22 can end early if a single write contains more than one zstd frame.
      const splitter = Duplex.from(async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) yield* frames.split(chunk);
      });
      splitter.on("error", fail);
      decoders.push(splitter);
      source.pipe(splitter);
      source = splitter;
    }
    source.pipe(decoder, { end: false });
    source.once("end", () => {
      if (!cancelled) {
        if (frames && !frames.complete()) { fail(new Error("Incomplete zstd response frame.")); return; }
        decoder.end();
      } else decoder.write(Buffer.alloc(0), error => {
        if (error) fail(error);
        else decoder.push(null);
      });
    });
    decoder.on("error", fail);
    decoders.push(decoder);
    source = decoder;
  }
  source.pipe(output);
  stream.once("close", () => { for (const decoder of decoders) decoder.destroy(); });
  return { stream, cancel() { cancelled = true; stream.end(); } };
}
