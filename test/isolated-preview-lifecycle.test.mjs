import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it.each([
  [false, "process.exit(23)", 23], [true, "process.exit(24)", 24],
  [false, "process.exit(0)", 0],
  ...(process.platform === "win32" ? [] : [[true, "process.kill(process.pid, 'SIGTERM')", 128 + constants.signals.SIGTERM]])
])("ends when the isolated child exits (already exited=%s, %s)", (alreadyExited, childCode, expected) => {
  const wrapper = `
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { waitForShutdown } from './scripts/isolated-preview-lifecycle.mjs';
    const child = spawn(process.execPath, ['-e', process.argv[1]], { stdio: 'ignore', env: {} });
    if (process.argv[2] === 'true') await once(child, 'exit');
    const before = ['SIGINT', 'SIGTERM'].map(s => process.listenerCount(s));
    const watchdog = setTimeout(() => process.exit(99), 2000);
    process.exitCode = await waitForShutdown(child);
    clearTimeout(watchdog);
    if (before.some((count, i) => count !== process.listenerCount(['SIGINT', 'SIGTERM'][i]))) process.exitCode = 98;
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", wrapper, childCode, String(alreadyExited)],
    { encoding: "utf8", env: {}, timeout: 4000 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(expected);
});

it.skipIf(process.platform === "win32").each([
  ...["node", "npm"].flatMap(launcher => ["parent", "terminal"].map(mode => ({ launcher, mode }))),
  { launcher: "npm", mode: "ordered" }
])("delivers one shutdown and waits for cleanup through $launcher via $mode", ({ launcher, mode }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "compactgate-preview-signals-"));
    try {
      const server = path.join(dir, "synthetic.mjs");
      const record = path.join(dir, "signals");
      writeFileSync(server, `
        import { appendFileSync } from 'node:fs';
        import { createServer } from 'node:http';
        const http = createServer();
        let stopping = false;
        for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
          appendFileSync(process.env.COMPACTGATE_CONFIG, signal + '\\n');
          if (stopping) process.exit(91);
          stopping = true; http.close(); setTimeout(() => process.exit(0), 100);
        });
        http.listen(0, '127.0.0.1', () => console.log(http.address().port));
        setTimeout(() => process.exit(96), 6000).unref();
      `);
      const wrapper = `
        import { once } from 'node:events';
        import { startServer, stopServer, waitForShutdown } from './scripts/isolated-preview-lifecycle.mjs';
        const before = ['SIGINT', 'SIGTERM'].map(s => process.listenerCount(s));
        const child = startServer(${JSON.stringify(server)}, ${JSON.stringify(dir)}, ${JSON.stringify(record)}, '', true);
        const shutdown = waitForShutdown(child);
        const [port] = await once(child.stdout, 'data');
        console.log('READY ' + child.pid + ' ' + process.pid + ' ' + port.toString().trim());
        process.exitCode = await shutdown;
        const stopped = stopServer(child);
        console.log('STOPPING');
        await stopped;
        if (before.some((count, i) => count !== process.listenerCount(['SIGINT', 'SIGTERM'][i]))) process.exitCode = 98;
        console.log('STOPPED');
      `;
      writeFileSync(path.join(dir, "supervisor.mjs"), wrapper.replace("'./scripts/isolated-preview-lifecycle.mjs'",
        JSON.stringify(path.resolve("scripts/isolated-preview-lifecycle.mjs"))));
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { preview: "node supervisor.mjs" } }));
      writeFileSync(path.join(dir, "user.npmrc"), "");
      writeFileSync(path.join(dir, "global.npmrc"), "");
      const npmCli = process.env.npm_execpath ?? realpathSync(path.join(path.dirname(realpathSync(process.execPath)), "npm"));
      const result = spawnSync("python3", ["test/helpers/isolated-preview-signal.py", mode, launcher,
        process.execPath, npmCli, dir], { encoding: "utf8", timeout: 8000 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(readFileSync(record, "utf8").trim().split("\n")).toEqual(["SIGTERM"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
