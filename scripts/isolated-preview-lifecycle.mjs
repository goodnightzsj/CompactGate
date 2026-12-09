import { constants } from "node:os";
import { spawn } from "node:child_process";

export function startServer(mainPath, runtimeDir, configPath, logDbPath, keepAlive) {
  const child = spawn(process.execPath, [mainPath], {
    cwd: runtimeDir,
    // Only the supervised preview owner handles terminal interrupts; keep the child's process handle referenced.
    detached: keepAlive && process.platform !== "win32",
    env: {
      PATH: "",
      TMPDIR: runtimeDir,
      COMPACTGATE_CONFIG: configPath,
      COMPACTGATE_LOG_DB: logDbPath,
      NODE_ENV: "production"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  child.once("exit", (code, signal) => {
    if (code !== 0 && code !== null) {
      console.error(`Isolated CompactGate exited with code ${code}.`);
      if (stderr.trim()) console.error(stderr.trim());
    } else if (signal && signal !== "SIGTERM") {
      console.error(`Isolated CompactGate exited with signal ${signal}.`);
    }
  });
  return child;
}

export async function stopServer(serverProcess) {
  if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) {
    if (serverProcess.exitCode !== 0) throw new Error(`Isolated server shutdown failed (${serverProcess.exitCode ?? serverProcess.signalCode}).`);
    return;
  }
  const exited = new Promise((resolve) => serverProcess.once("exit", (code, signal) => resolve({ code, signal })));
  serverProcess.kill("SIGTERM");
  const deadline = setTimeout(() => serverProcess.kill("SIGKILL"), 12_000);
  try {
    const { code, signal } = await exited;
    if (code !== 0) throw new Error(`Isolated server shutdown failed (${code ?? signal}).`);
  } finally { clearTimeout(deadline); }
}

export function waitForShutdown(child) {
  return new Promise((resolve) => {
    const finish = (code) => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      child.off("exit", exited);
      resolve(code);
    };
    // npm can forward a second terminal signal while stopServer is still awaiting the child.
    const stop = () => resolve(0);
    const exited = (code, signal) => finish(code ?? 128 + constants.signals[signal]);
    if (child.exitCode !== null || child.signalCode !== null) return exited(child.exitCode, child.signalCode);
    child.once("exit", exited);
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}
