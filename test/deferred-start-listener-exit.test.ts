import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it.each(["absent", "disappears", "draining", "healthy", "timeout"])("handles an initially listening process: %s", mode => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), "cg-audit20-defer-"));
  try {
    writeFileSync(path.join(fixture, "calls"), "");
    const shell = [
      'launchctl() { case "$1" in',
      '  bootstrap) return 5;;',
      '  kickstart) echo "$*" >> "$RUNTIME_DIR/calls"; [[ -f "$RUNTIME_DIR/old-exited" ]] || echo premature >> "$RUNTIME_DIR/calls"; touch "$RUNTIME_DIR/started";;',
      '  print) if [[ -f "$RUNTIME_DIR/started" ]]; then echo "pid = 43"; elif [[ ! -f "$RUNTIME_DIR/old-exited" ]]; then echo "pid = 42"; fi;;',
      'esac; }',
      'curl() { [[ "$MODE" == healthy || -f "$RUNTIME_DIR/started" ]]; }',
      'lsof() { if [[ -f "$RUNTIME_DIR/started" ]]; then echo 43; elif [[ "$MODE" != absent && ! -f "$RUNTIME_DIR/closed" ]]; then echo 42; fi; }',
      'sleep() { if [[ "$1" != 0 ]]; then SECONDS=$((SECONDS + 1)); if [[ "$MODE" != timeout ]]; then touch "$RUNTIME_DIR/closed"; if [[ "$MODE" != draining || "$SECONDS" -ge 2 ]]; then touch "$RUNTIME_DIR/old-exited"; fi; fi; fi; }',
      'source "$1" --fire 0'
    ].join("\n");
    const script = path.resolve("scripts/defer-start.sh");
    const result = spawnSync("/bin/bash", ["-c", shell, "fixture", script], {
      cwd: fixture, encoding: "utf8", timeout: 3000,
      env: { PATH: "/usr/bin:/bin", NODE_BIN: process.execPath, PROJECT_DIR: fixture,
        RUNTIME_DIR: fixture, HEALTHCHECK_RETRIES: "4", COMPACTGATE_LAUNCH_LABEL: "synthetic-only",
        MODE: mode }
    });
    expect(result.error).toBeUndefined();
    const log = readFileSync(path.join(fixture, "compactgate.defer-start.log"), "utf8");
    const calls = readFileSync(path.join(fixture, "calls"), "utf8");
    expect(result.status, log + calls).toBe(mode === "timeout" ? 1 : 0);
    if (mode === "healthy" || mode === "timeout") expect(calls).toBe("");
    else {
      expect(calls).toMatch(/^kickstart gui\/\d+\/synthetic-only\n$/);
      expect(log).toContain("Recovered; listening");
    }
    expect(calls).not.toContain("-k");
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
