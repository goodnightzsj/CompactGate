import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it.each(["already-exited", "still-draining", "never-exits", "unreadable", "automatic-replacement", "foreign-listener"])(
  "handles deferred start when the old PID is %s", mode => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), "cg-audit19-defer-"));
  try {
    if (mode === "already-exited") writeFileSync(path.join(fixture, "old-exited"), "");
    writeFileSync(path.join(fixture, "calls"), "");
    const shell = [
      'launchctl() { case "$1" in',
      '  bootstrap) echo bootstrap >> "$RUNTIME_DIR/calls"; return 5;;',
      '  kickstart) echo "kickstart $*" >> "$RUNTIME_DIR/calls"; if [[ -f "$RUNTIME_DIR/old-exited" ]]; then touch "$RUNTIME_DIR/started"; else echo premature >> "$RUNTIME_DIR/calls"; fi;;',
      '  print) if [[ "$MODE" == unreadable ]]; then return 5; elif [[ -f "$RUNTIME_DIR/started" ]]; then echo "pid = 43"; elif [[ ! -f "$RUNTIME_DIR/old-exited" ]]; then echo "pid = 42"; fi;;',
      'esac; }',
      'curl() { [[ -f "$RUNTIME_DIR/started" ]]; }',
      'lsof() { if [[ -f "$RUNTIME_DIR/started" ]]; then if [[ "$MODE" == foreign-listener ]]; then echo 99; else echo 43; fi; fi; }',
      'sleep() { if [[ "$1" != 0 ]]; then if [[ "$MODE" != never-exits ]]; then touch "$RUNTIME_DIR/old-exited"; fi; if [[ "$MODE" == *replacement || "$MODE" == foreign-listener ]]; then touch "$RUNTIME_DIR/started"; fi; SECONDS=$((SECONDS + 1)); fi; }',
      'source "$1" --fire 0'
    ].join("\n");
    const result = spawnSync("/bin/bash", ["-c", shell, "fixture", path.resolve("scripts/defer-start.sh")], {
      cwd: fixture, encoding: "utf8", timeout: 3000,
      env: { PATH: "/usr/bin:/bin", NODE_BIN: process.execPath, PROJECT_DIR: fixture,
        RUNTIME_DIR: fixture, HEALTHCHECK_RETRIES: "4", COMPACTGATE_LAUNCH_LABEL: "synthetic-only", MODE: mode }
    });
    expect(result.error).toBeUndefined();
    const log = readFileSync(path.join(fixture, "compactgate.defer-start.log"), "utf8");
    const calls = readFileSync(path.join(fixture, "calls"), "utf8");
    const successful = ["already-exited", "still-draining", "automatic-replacement"].includes(mode);
    expect(result.status === 0, log + calls).toBe(successful);
    if (successful) expect(log).toContain("Recovered; listening");
    expect(calls).not.toMatch(/premature|-k/);
    if (mode === "already-exited" || mode === "still-draining") expect(calls).toContain("kickstart");
    else expect(calls).toBe("");
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
