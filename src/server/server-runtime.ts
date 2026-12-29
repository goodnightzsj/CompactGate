import type { StudioSnapshotEvent } from "../shared/types.js";
import type { ClaudeKeyPoolState } from "./claude-key-pool.js";
import type { ClientIdentityStore } from "./client-identity-store.js";
import type { CodexVersionMonitor } from "./codex-version.js";
import type { CompactionBridgeStore } from "./compaction-bridge.js";
import type { ConfigStore } from "./config.js";
import type { DebugCaptureWriter } from "./debug-capture.js";
import type { RequestLogger } from "./logger.js";
import type { LiveRequestTracker } from "./live-requests.js";
import type { PrimaryFailoverState } from "./primary-failover.js";
import { createStudioSnapshot, type StudioEventBroadcaster } from "./studio-events.js";

/**
 * Composition root for request handling. Before this existed every handler
 * re-declared the same nine services as positional parameters, so adding a
 * service meant editing seven signatures and every test call site. Handlers now
 * receive one runtime; tests can build a partial one with `createTestRuntime`
 * helpers or a plain object.
 */
export interface ServerRuntime {
  configStore: ConfigStore;
  logger: RequestLogger;
  captureWriter: DebugCaptureWriter;
  compactionBridge: CompactionBridgeStore;
  studioEvents: StudioEventBroadcaster;
  primaryFailover: PrimaryFailoverState;
  codexVersionMonitor: CodexVersionMonitor;
  claudeKeyPool: ClaudeKeyPoolState;
  clientIdentity: ClientIdentityStore;
  liveRequests: LiveRequestTracker;
}

/** One snapshot owner so every broadcast path builds the same payload. */
export function runtimeStudioSnapshot(runtime: ServerRuntime): StudioSnapshotEvent {
  return createStudioSnapshot(
    runtime.configStore,
    runtime.studioEvents.listen,
    runtime.logger,
    runtime.codexVersionMonitor,
    runtime.clientIdentity,
    runtime.primaryFailover,
    runtime.claudeKeyPool,
    runtime.captureWriter
  );
}

export function broadcastRuntimeSnapshot(
  runtime: ServerRuntime,
  overrides?: Partial<StudioSnapshotEvent>
): void {
  runtime.studioEvents.broadcastSnapshot({ ...runtimeStudioSnapshot(runtime), ...overrides });
}
