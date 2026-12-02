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
      if (layer === "zstd" && !completeZstdFrames(bytes)) throw new Error("Incomplete zstd response frame.");
      bytes = decode(bytes, { maxOutputLength });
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

/** Cancel drains already accepted bytes at each layer without manufacturing an EOF. */
export function contentDecoder(encoding: string, destination?: Transform, onFailure?: () => void) {
  const layers = decodingOrder(encoding);
  if (!layers.length) return null;
  const output = destination ?? new PassThrough();
  const input = new PassThrough();
  const stream = Duplex.from({ writable: input, readable: output });
  function fail(error: Error) { onFailure?.(); stream.destroy(error); }
  const decoders: Transform[] = [];
  let cancelled = false;
  let source: Transform = input;
  for (const layer of layers) {
    const decoder = layer === "br" ? zlib.createBrotliDecompress() : layer === "deflate" ? zlib.createInflate() :
      layer === "zstd" ? zlib.createZstdDecompress() : zlib.createGunzip();
    const frames = layer === "zstd" ? new ZstdFrameChecker() : null;
    source.pipe(decoder, { end: false });
    if (frames) source.on("data", (chunk: Buffer) => frames.write(chunk));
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
