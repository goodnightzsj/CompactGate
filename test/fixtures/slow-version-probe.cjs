#!/usr/bin/env node
process.on("SIGTERM", () => {});
process.stdin.resume();
process.stdin.on("end", () => {
  process.stdout.write(`synthetic-pid=${process.pid}\n`);
  setTimeout(() => process.stdout.write("codex-cli 0.144.6\n"), 500);
});
