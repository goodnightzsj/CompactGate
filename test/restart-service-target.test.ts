import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it.each(["match", "disk-entry", "disk-cwd", "disk-label", "disk-program", "loaded-entry", "loaded-cwd", "loaded-program", "unreadable"])(
  "only restarts the verified checkout: %s", (mode) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "cg-restart-target-"));
    try {
      const project = path.join(root, "new checkout"), prior = path.join(root, "old checkout");
      for (const dir of [project, prior]) {
        mkdirSync(path.join(dir, "dist/server"), { recursive: true });
        writeFileSync(path.join(dir, "dist/server/main.js"), "// synthetic fixture");
      }
      const entry = (dir: string) => path.join(dir, "dist/server/main.js");
      const plist = path.join(root, "fixture.plist");
      writeFileSync(plist, "{}");
      // Only shell substitutes can bootstrap, inspect or kickstart a job.
      const commands = [
        'plutil() { case "$2" in Label) echo "$DISK_LABEL";; ProgramArguments.0) echo /bin/sh;; ProgramArguments.1) echo "$NODE_BIN";;',
        '  ProgramArguments.2) echo "$DISK_ENTRY";; WorkingDirectory) echo "$DISK_CWD";; Program) [[ "$MODE" == disk-program ]] && echo /bin/ls;; *) return 1;; esac; }',
        'launchctl() { case "$1" in bootstrap) return 5;; kickstart) echo kickstart >> "$RUNTIME_DIR/calls";;',
        '  print) [[ "$MODE" != unreadable ]] || return 5',
        '  printf "gui/501/fixture = {\\n\\tprogram = %s\\n\\targuments = {\\n\\t\\t/bin/sh\\n\\t\\t%s\\n\\t\\t%s\\n\\t}\\n\\tworking directory = %s\\n\\tpid = 42\\n}\\n" "$ACTIVE_PROGRAM" "$NODE_BIN" "$ACTIVE_ENTRY" "$ACTIVE_CWD";; esac; }',
        'lsof() { echo 42; }; curl() { return 0; }',
        'source "$1" --worker'
      ].join("\n");
      writeFileSync(path.join(root, "calls"), "");
      const result = spawnSync("/bin/bash", ["-c", commands, "fixture", path.resolve("scripts/restart-service.sh")], {
        cwd: root, encoding: "utf8", timeout: 3000,
        env: { PATH: "/usr/bin:/bin", MODE: mode, NODE_BIN: process.execPath, RUNTIME_DIR: root,
          PROJECT_DIR: project, COMPACTGATE_LAUNCH_LABEL: "fixture", COMPACTGATE_LAUNCH_PLIST: plist,
          COMPACTGATE_HEALTHCHECK_RETRIES: "1", DISK_LABEL: mode === "disk-label" ? "other" : "fixture",
          DISK_ENTRY: entry(mode === "disk-entry" ? prior : project), DISK_CWD: mode === "disk-cwd" ? prior : project,
          ACTIVE_PROGRAM: mode === "loaded-program" ? "/bin/ls" : "/bin/sh",
          ACTIVE_ENTRY: entry(mode === "loaded-entry" ? prior : project), ACTIVE_CWD: mode === "loaded-cwd" ? prior : project }
      });
      const log = readFileSync(path.join(root, "compactgate.restart.log"), "utf8");
      expect(result.error).toBeUndefined();
      expect(readFileSync(path.join(root, "calls"), "utf8"), log).toBe(mode === "match" ? "kickstart\n" : "");
      expect(result.status === 0, log).toBe(mode === "match");
      expect(log.includes("Restart complete")).toBe(mode === "match");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
);
