import type { IncomingHttpHeaders } from "node:http";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  CaptureRecord,
  CaptureSerializedBody
} from "../shared/types.js";
import { isRecord } from "../shared/records.js";
import { captureRecordWithDecodedBodies } from "./capture-body-decode.js";

export type { CaptureRecord } from "../shared/types.js";

export type CaptureReadResult =
  | { status: "found"; record: CaptureRecord; content: Buffer }
  | { status: "missing" }
  | { status: "unavailable" };

const DEFAULT_MAX_CAPTURE_BODY_BYTES = 8 * 1024 * 1024;
/** Longest a write-triggered prune may trust the in-memory estimate. */
const PRUNE_SCAN_MAX_SKIP_MS = 60_000;
const DEFAULT_MAX_CAPTURE_DIR_BYTES = 20 * 1024 * 1024 * 1024;
const CAPTURE_FILE_PREFIX = "compactgate-capture-";
const MAX_CAPTURE_FILENAME_CHARS = 240;
const CAPTURE_FILE_PATTERN = new RegExp(
  `^(?:${CAPTURE_FILE_PREFIX})?\\d{4,}-(?:primary|compact|claude)-[a-z0-9-]+-` +
    "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.json$",
  "i"
);

export class DebugCaptureWriter {
  private sequence = 0;

  private readonly protectedCapturePaths = new Set<string>();

  private readonly directoryByteEstimates = new Map<string, number>();

  private readonly lastPruneScanAt = new Map<string, number>();

  private readonly maxDirBytesByCaptureDir = new Map<string, number>();

  private readonly pruneStates = new Map<
    string,
    {
      maxDirBytes: number;
      requested: boolean;
      promise: Promise<void> | null;
    }
  >();

  private constructor(
    private captureDir: string | null,
    private maxBodyBytes: number,
    private maxDirBytes: number,
    /**
     * Called once per prune pass with every capture it deleted, not once per
     * file: lowering the directory cap can purge the whole directory, and a
     * per-file callback turned that into thousands of individual SQLite updates
     * and SSE frames written synchronously to every open Studio.
     */
    private readonly onCapturesPurged: (capturePaths: string[]) => void = () => {}
  ) {}

  static fromEnv(onCapturesPurged?: (capturePaths: string[]) => void): DebugCaptureWriter {
    return DebugCaptureWriter.fromConfig(
      null,
      DEFAULT_MAX_CAPTURE_BODY_BYTES,
      DEFAULT_MAX_CAPTURE_DIR_BYTES,
      onCapturesPurged
    );
  }

  static fromConfig(
    captureDir: string | null,
    maxBodyBytes = DEFAULT_MAX_CAPTURE_BODY_BYTES,
    maxDirBytes = DEFAULT_MAX_CAPTURE_DIR_BYTES,
    onCapturesPurged?: (capturePaths: string[]) => void
  ): DebugCaptureWriter {
    const writer = new DebugCaptureWriter(
      null,
      DEFAULT_MAX_CAPTURE_BODY_BYTES,
      DEFAULT_MAX_CAPTURE_DIR_BYTES,
      onCapturesPurged ?? (() => {})
    );
    writer.configure(captureDir, maxBodyBytes, maxDirBytes);
    return writer;
  }

  configure(
    captureDir: string | null,
    maxBodyBytes = DEFAULT_MAX_CAPTURE_BODY_BYTES,
    maxDirBytes = DEFAULT_MAX_CAPTURE_DIR_BYTES
  ): void {
    const envDir = process.env.COMPACTGATE_CAPTURE_DIR?.trim();
    this.captureDir = envDir
      ? path.resolve(envDir)
      : captureDir
        ? path.resolve(captureDir)
        : null;
    const envMax = process.env.COMPACTGATE_CAPTURE_BODY_MAX_BYTES;
    this.maxBodyBytes = envMax ? normalizeMaxCaptureBodyBytes(envMax) : maxBodyBytes;
    this.maxDirBytes = maxDirBytes;
    if (this.captureDir) {
      this.maxDirBytesByCaptureDir.set(this.captureDir, maxDirBytes);
      void this.pruneOldCaptures();
    }
  }

  isEnabled(): boolean {
    return this.captureDir !== null;
  }

  /** Read-only storage footprint for health views; never triggers a directory scan. */
  usage(): { directory: string | null; bytes: number | null; max_bytes: number } {
    const directory = this.captureDir;
    if (!directory) {
      return { directory: null, bytes: null, max_bytes: this.maxDirBytes };
    }
    const bytes = this.directoryByteEstimates.get(directory);
    return {
      directory,
      bytes: bytes === undefined ? null : bytes,
      max_bytes: this.maxDirBytesByCaptureDir.get(directory) ?? this.maxDirBytes
    };
  }

  serializeBody(buffer: Buffer): CaptureSerializedBody {
    return serializeBody(buffer, this.maxBodyBytes);
  }

  async readCapture(
    capturePath: string,
    requestId: string,
    decodeBodies = true,
    signal?: AbortSignal
  ): Promise<CaptureReadResult> {
    signal?.throwIfAborted();
    if (!path.isAbsolute(capturePath)) {
      return { status: "unavailable" };
    }

    const resolvedPath = path.resolve(capturePath);
    if (!isManagedCaptureFilename(path.basename(resolvedPath))) {
      return { status: "unavailable" };
    }

    try {
      const handle = await open(resolvedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stats = await handle.stat();
        if (!stats.isFile()) {
          return { status: "unavailable" };
        }

        const content = await handle.readFile({ signal });
        signal?.throwIfAborted();
        const parsed = JSON.parse(content.toString("utf8")) as unknown;
        if (!isRecord(parsed) || parsed.request_id !== requestId) {
          return { status: "unavailable" };
        }

        return {
          status: "found",
          // Shape is trusted: this process wrote the file. The real gates are the
          // managed-filename pattern, O_NOFOLLOW, isFile(), and the request_id match.
          record: decodeBodies
            ? captureRecordWithDecodedBodies(parsed as unknown as CaptureRecord)
            : parsed as unknown as CaptureRecord,
          content
        };
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") return { status: "missing" };
      if (isRecord(error) && error.code === "ELOOP") return { status: "unavailable" };
      throw error;
    }
  }

  async write(
    record: CaptureRecord,
    onWritten?: (capturePath: string) => void
  ): Promise<string | null> {
    const captureDir = this.captureDir;
    if (!captureDir) {
      return null;
    }

    this.sequence += 1;
    const filename = captureFilename(this.sequence, record);
    const absolutePath = path.join(captureDir, filename);
    this.protectedCapturePaths.add(absolutePath);
    // Serialized once and reused for both the write and the size estimate: a record
    // carries up to four bodies, so a second `JSON.stringify` duplicated tens of MiB
    // of string work per capture.
    const serialized = `${JSON.stringify(record, null, 2)}\n`;
    try {
      await mkdir(captureDir, { recursive: true });
      // Publish atomically: a reader that lists the directory (the capture API
      // and the scenario-test poller both read every managed `.json`) must never
      // observe a half-written capture, and a crash mid-write must not leave a
      // truncated file that looks like a real one. The `.tmp` sibling does not
      // match the managed filename pattern, so pruning and reads ignore it.
      const tempPath = `${absolutePath}.tmp`;
      try {
        await writeFile(tempPath, serialized, "utf8");
        await rename(tempPath, absolutePath);
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
      onWritten?.(absolutePath);
      return absolutePath;
    } finally {
      this.protectedCapturePaths.delete(absolutePath);
      const effectiveMaxDirBytes = this.maxDirBytesByCaptureDir.get(captureDir) ?? this.maxDirBytes;
      this.addToDirectoryByteEstimate(captureDir, Buffer.byteLength(serialized));
      if (!this.canSkipPruneScan(captureDir, effectiveMaxDirBytes)) {
        void this.requestPrune(captureDir, effectiveMaxDirBytes);
      }
    }
  }

  pruneOldCaptures(): Promise<void> {
    const captureDir = this.captureDir;
    if (!captureDir) {
      return Promise.resolve();
    }

    // An explicit prune never trusts the estimate. It is the "actually check now"
    // entry point — `configure` calls it before any capture exists, and a config
    // change calls it after the cap moves — so skipping here let a directory that
    // this process did not fill (captures left by an earlier run, a second
    // instance, files dropped in by hand) stay unbounded forever.
    return this.requestPrune(captureDir, this.maxDirBytes);
  }

  /** Called after request writers drain, before their SQLite callback owner closes. */
  async flush(): Promise<void> {
    for (;;) {
      const pending = [...this.pruneStates.values()].flatMap((state) => state.promise ? [state.promise] : []);
      if (pending.length === 0) return;
      await Promise.all(pending);
    }
  }

  /**
   * Tracks the directory's size in memory so the common case can skip the scan.
   * Every capture write used to trigger a full `readdir` plus a `stat` per file —
   * measured 300 ms for a 10,000-file directory — even when the total was nowhere
   * near the cap, and the default 20 GiB cap makes tens of thousands of files a
   * normal steady state. The estimate is only ever used to decide whether a scan
   * is needed; a scan always recomputes the true total, so drift self-corrects.
   */
  private addToDirectoryByteEstimate(captureDir: string, bytes: number): void {
    const known = this.directoryByteEstimates.get(captureDir);
    if (known !== undefined) {
      this.directoryByteEstimates.set(captureDir, known + bytes);
    }
  }

  private canSkipPruneScan(captureDir: string, maxDirBytes: number): boolean {
    const known = this.directoryByteEstimates.get(captureDir);
    if (known === undefined || known >= maxDirBytes) {
      return false;
    }

    // External changes appear on the next write after the interval or an explicit scan.
    const lastScanAt = this.lastPruneScanAt.get(captureDir);
    return lastScanAt !== undefined && Date.now() - lastScanAt < PRUNE_SCAN_MAX_SKIP_MS;
  }

  private requestPrune(captureDir: string, maxDirBytes: number): Promise<void> {
    let state = this.pruneStates.get(captureDir);
    if (!state) {
      state = {
        maxDirBytes,
        requested: false,
        promise: null
      };
      this.pruneStates.set(captureDir, state);
    }

    state.maxDirBytes = maxDirBytes;
    state.requested = true;
    if (state.promise) {
      return state.promise;
    }

    const prunePromise = this.runPruneLoop(captureDir, state).finally(async () => {
      if (state.promise === prunePromise) {
        state.promise = null;
      }
      if (state.requested) {
        await this.requestPrune(captureDir, state.maxDirBytes);
      } else {
        this.pruneStates.delete(captureDir);
      }
    });
    state.promise = prunePromise;
    return prunePromise;
  }

  private async runPruneLoop(
    captureDir: string,
    state: { maxDirBytes: number; requested: boolean }
  ): Promise<void> {
    do {
      state.requested = false;
      if (await this.pruneOnce(captureDir, state)) state.requested = true;
    } while (state.requested);
  }

  private async pruneOnce(captureDir: string, state: { maxDirBytes: number }): Promise<boolean> {
    const estimateAtStart = this.directoryByteEstimates.get(captureDir) ?? 0;
    this.directoryByteEstimates.set(captureDir, estimateAtStart);
    try {
      const files = await readdir(captureDir);
      const captureFiles = files.filter(isManagedCaptureFilename);
      const fileSizes: Array<{ path: string; size: number; mtime: Date }> = [];
      let scanComplete = true;

      for (const file of captureFiles) {
        const fullPath = path.join(captureDir, file);
        try {
          const stats = await stat(fullPath);
          if (!stats.isFile()) {
            continue;
          }
          fileSizes.push({ path: fullPath, size: stats.size, mtime: stats.mtime });
        } catch (error) {
          if (!isRecord(error) || error.code !== "ENOENT") {
            scanComplete = false;
            console.error("[CompactGate] Failed to stat capture during cleanup.", error);
          }
        }
      }

      fileSizes.sort((a, b) => {
        const mtimeDifference = a.mtime.getTime() - b.mtime.getTime();
        return mtimeDifference !== 0 ? mtimeDifference : a.path.localeCompare(b.path);
      });

      let totalBytes = fileSizes.reduce((sum, f) => sum + f.size, 0);
      const purgedPaths: string[] = [];

      for (const file of fileSizes) {
        // Configuration can change while scanning or waiting for the previous deletion.
        if (totalBytes <= state.maxDirBytes) {
          break;
        }
        if (this.protectedCapturePaths.has(file.path)) {
          continue;
        }
        try {
          await unlink(file.path);
          totalBytes -= file.size;
          purgedPaths.push(file.path);
        } catch (error) {
          if (isRecord(error) && error.code === "ENOENT") totalBytes -= file.size;
          else console.error("[CompactGate] Failed to unlink capture during cleanup.", error);
        }
      }

      if (purgedPaths.length > 0) {
        try {
          this.onCapturesPurged(purgedPaths);
        } catch (error) {
          // The files are already gone; a notification failure must not make the
          // next pass delete more to compensate.
          console.error("[CompactGate] Failed to notify capture cleanup.", error);
        }
      }
      // A write after readdir can be absent here. Carry overlapping writes forward;
      // if they might cross the cap, verify against real file sizes before evicting.
      const writtenDuringScan = this.directoryByteEstimates.get(captureDir)! - estimateAtStart;
      if (!scanComplete) {
        this.directoryByteEstimates.delete(captureDir);
        return false;
      }
      const estimate = totalBytes + writtenDuringScan;
      this.directoryByteEstimates.set(captureDir, estimate);
      this.lastPruneScanAt.set(captureDir, Date.now());
      return writtenDuringScan > 0 && estimate >= state.maxDirBytes;
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") {
        // The directory does not exist yet (no capture written), so its
        // footprint is zero rather than "not scanned"; the next write updates
        // this estimate directly.
        this.directoryByteEstimates.set(captureDir, 0);
        return false;
      }
      this.directoryByteEstimates.delete(captureDir);
      console.error("[CompactGate] Failed to scan capture directory.", error);
      return false;
    }
  }
}

function isManagedCaptureFilename(filename: string): boolean {
  return CAPTURE_FILE_PATTERN.test(filename);
}

export function serializeHeaders(
  headers: IncomingHttpHeaders | Record<string, string | string[]>,
  additionalSensitiveNames: readonly string[] = []
): Record<string, string | string[]> {
  const next: Record<string, string | string[]> = Object.create(null);
  const additionalSensitive = new Set(additionalSensitiveNames.map((name) => name.toLowerCase()));

  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }

    if (isSensitiveHeader(name) || additionalSensitive.has(name.toLowerCase())) {
      next[name] = "[redacted]";
      continue;
    }

    if (Array.isArray(value)) {
      next[name] = [...value];
      continue;
    }

    next[name] = value;
  }

  return next;
}

function isSensitiveHeader(name: string): boolean {
  const lowerName = name.toLowerCase();
  return (
    lowerName === "authorization" ||
    lowerName === "proxy-authorization" ||
    lowerName === "x-api-key" ||
    lowerName === "api-key" ||
    lowerName === "anthropic-api-key" ||
    lowerName === "x-anthropic-api-key" ||
    lowerName === "x-goog-api-key" ||
    lowerName === "cookie" ||
    lowerName === "set-cookie"
  );
}

export function serializeBody(
  buffer: Buffer,
  maxBodyBytes = DEFAULT_MAX_CAPTURE_BODY_BYTES
): CaptureSerializedBody {
  const capturedBody = buffer.subarray(0, Math.max(0, maxBodyBytes));
  // base64 only. Storing the UTF-8 decode alongside it cost 1.0x the bytes for
  // a plain body and 1.7x for a brotli one — where every invalid byte becomes a
  // 3-byte replacement char, so the copy is bigger than the original and cannot
  // be turned back into it. The API rehydrates readable text on the way out.
  return {
    byte_length: buffer.byteLength,
    captured_byte_length: capturedBody.byteLength,
    truncated: capturedBody.byteLength < buffer.byteLength,
    base64: capturedBody.toString("base64")
  };
}

function sanitizePath(pathname: string): string {
  return pathname.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "root";
}

function captureFilename(sequence: number, record: CaptureRecord): string {
  const prefix =
    `${CAPTURE_FILE_PREFIX}${String(sequence).padStart(4, "0")}-${record.route}-`;
  const suffix = `-${record.request_id}.json`;
  const maxPathChars = Math.max(
    1,
    MAX_CAPTURE_FILENAME_CHARS - prefix.length - suffix.length
  );
  const pathSegment =
    sanitizePath(record.path).slice(0, maxPathChars).replace(/-+$/g, "") ||
    "root".slice(0, maxPathChars) ||
    "r";
  return `${prefix}${pathSegment}${suffix}`;
}

function normalizeMaxCaptureBodyBytes(value: string | undefined): number {
  const text = value?.trim();
  const parsed = text && /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 0) {
    return DEFAULT_MAX_CAPTURE_BODY_BYTES;
  }

  return parsed;
}
