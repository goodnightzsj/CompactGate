type FramePart = "magic" | "descriptor" | "header" | "block" | "payload" | "checksum" | "skip-size" | "skip-body";

/** Frame boundaries only; zlib still validates compressed payloads and checksums. */
export class ZstdFrameChecker {
  private part: FramePart = "magic";
  private remaining = 4;
  private filled = 0;
  private readonly field = Buffer.alloc(4);
  private checksum = false;
  private lastBlock = false;
  private invalid = false;
  private frames = 0;

  write(chunk: Buffer): void {
    for (const _part of this.split(chunk)) { /* Validate without decoding. */ }
  }

  *split(chunk: Buffer): Generator<Buffer> {
    let offset = 0;
    let start = 0;
    while (offset < chunk.length && !this.invalid) {
      const length = Math.min(this.remaining, chunk.length - offset);
      if (this.part === "magic" || this.part === "descriptor" || this.part === "block" || this.part === "skip-size") {
        chunk.copy(this.field, this.filled, offset, offset + length);
      }
      offset += length;
      this.remaining -= length;
      this.filled += length;
      if (this.remaining === 0) {
        const frames = this.frames;
        this.advance();
        if (this.frames !== frames) {
          yield chunk.subarray(start, offset);
          start = offset;
        }
      }
    }
    if (start < chunk.length) yield chunk.subarray(start);
  }

  complete(): boolean {
    return !this.invalid && this.frames > 0 && this.part === "magic" && this.filled === 0;
  }

  private expect(part: FramePart, length: number): void {
    this.part = part;
    this.remaining = length;
    this.filled = 0;
    if (length === 0) this.advance();
  }

  private finishFrame(): void {
    this.frames += 1;
    this.expect("magic", 4);
  }

  private advance(): void {
    switch (this.part) {
      case "magic": {
        const magic = this.field.readUInt32LE();
        if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) this.expect("skip-size", 4);
        else if (magic === 0xfd2fb528) this.expect("descriptor", 1);
        else this.invalid = true;
        break;
      }
      case "descriptor": {
        const descriptor = this.field[0];
        const singleSegment = (descriptor & 0x20) !== 0;
        this.checksum = (descriptor & 4) !== 0;
        this.expect("header", (singleSegment ? 0 : 1) + [0, 1, 2, 4][descriptor & 3] +
          [singleSegment ? 1 : 0, 2, 4, 8][descriptor >>> 6]);
        break;
      }
      case "header": this.expect("block", 3); break;
      case "block": {
        const block = this.field.readUIntLE(0, 3);
        const type = (block >>> 1) & 3;
        if (type === 3) { this.invalid = true; break; }
        this.lastBlock = (block & 1) !== 0;
        this.expect("payload", type === 1 ? 1 : block >>> 3);
        break;
      }
      case "payload":
        if (!this.lastBlock) this.expect("block", 3);
        else if (this.checksum) this.expect("checksum", 4);
        else this.finishFrame();
        break;
      case "skip-size": this.expect("skip-body", this.field.readUInt32LE()); break;
      case "skip-body":
      case "checksum": this.finishFrame(); break;
    }
  }
}

export function completeZstdFrames(bytes: Buffer): boolean {
  const frames = new ZstdFrameChecker();
  frames.write(bytes);
  return frames.complete();
}
