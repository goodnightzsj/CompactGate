import { spawn, spawnSync } from "node:child_process";
import { constants } from "node:os";
import { describe, expect, it } from "vitest";
import {
  buildClaudeLaunch,
  buildCodexLaunch,
  parseAgentCommand,
  runAgentLauncher
} from "../src/server/agent-launcher.js";

describe("agent launcher", () => {
  it.each(["?", "#", "?#", "?query", "#fragment"])("rejects a gateway URL with a %s delimiter", suffix => {
    const options = { serverUrl: `http://gateway.invalid/v1${suffix}`, env: {} };
    for (const build of [buildClaudeLaunch, buildCodexLaunch]) expect(() => build(options)).toThrow("without credentials, query, or hash");
  });
  it.each(["/v1///", "/anthropic//", "///"])("strips trailing slashes before recognizing the protocol suffix %s", suffix => {
    const options = { serverUrl: `http://gateway.invalid/prefix%3F%23${suffix}`, env: {} };
    expect(buildCodexLaunch(options).args[3]).toContain('base_url = "http://gateway.invalid/prefix%3F%23/v1"');
    expect(JSON.parse(buildClaudeLaunch(options).args[1]).env.ANTHROPIC_BASE_URL).toBe("http://gateway.invalid/prefix%3F%23/anthropic");
  });
  it.skipIf(process.platform === "win32").each(["codex", "claude"].flatMap(kind =>
    ["terminal", "pipe", "redirected", "background", "directed"].map(mode => [kind, mode])))(
    "%s delivers a %s interrupt once and keeps the agent's exit code", (kind, mode) => {
      const agent = `
        let count = 0;
        process.on('SIGINT', () => {
          console.log('INT', ++count);
          if (count === 1) setTimeout(() => { console.log('DONE'); process.exit(37); }, 300);
        });
        console.log('READY');
        setTimeout(() => process.exit(5), 2000);
      `;
      const wrapper = `
        import { runAgentLauncher } from './src/server/agent-launcher.ts';
        process.exitCode = await runAgentLauncher([${JSON.stringify(kind)}]);
      `;
      const result = spawnSync("python3", ["test/helpers/agent-signal-probe.py", process.execPath, mode, wrapper, agent],
        { encoding: "utf8", timeout: 12_000 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(37);
      expect(result.stdout.match(/INT \d+/g)).toEqual(["INT 1"]);
    });
  it.skipIf(process.platform === "win32").each([0, 7, "SIGINT", "SIGTERM", "SIGHUP"] as const)(
    "preserves native process identity and exit status %s", status => {
      const wrapper = `
        import { runAgentLauncher } from './src/server/agent-launcher.ts';
        process.env.COMPACTGATE_TEST_LAUNCH_PID = String(process.pid);
        process.exitCode = await runAgentLauncher(['codex']);
      `;
      const agent = `
        if (String(process.pid) !== process.env.COMPACTGATE_TEST_LAUNCH_PID) process.exit(99);
        ${typeof status === "number" ? `process.exit(${status});` : `process.kill(process.pid, '${status}');`}
      `;
      const result = spawnSync("python3", ["test/helpers/agent-signal-probe.py", process.execPath, "exit", wrapper, agent],
        { encoding: "utf8", timeout: 12_000 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(typeof status === "number" ? status : 128 + constants.signals[status]);
    });

  it.skipIf(process.platform === "win32")("reports a missing native executable with the standard command-not-found status", () => {
    const wrapper = `import { runAgentLauncher } from './src/server/agent-launcher.ts'; await runAgentLauncher(['codex']);`;
    const result = spawnSync("python3", ["test/helpers/agent-signal-probe.py", process.execPath, "missing", wrapper, ""],
      { encoding: "utf8", timeout: 12_000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(127);
    expect(result.stderr).toContain("codex");
  });
  it.skipIf(process.platform === "win32" || !process.execve).each(["codex", "claude"].flatMap(kind =>
    ["win32", "os400"].map(platform => [kind, platform])))(
    "%s uses a child when execve is exposed but unsupported on %s", (kind, platform) => {
      const wrapper = `
        import { runAgentLauncher } from './src/server/agent-launcher.ts';
        Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
        process.exitCode = await runAgentLauncher([${JSON.stringify(kind)}]);
      `;
      const result = spawnSync("python3", ["test/helpers/agent-signal-probe.py", process.execPath, "exit", wrapper, "process.exit(37)"],
        { encoding: "utf8", timeout: 12_000 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(37);
    });
  it.each(["SIGINT", "SIGTERM", "SIGKILL"] as const)("preserves a real child's %s exit status", async signal => {
    const listeners = process.listenerCount("SIGINT");
    const spawnFixture = (() => spawn(process.execPath, ["-e", `process.kill(process.pid, '${signal}')`],
      { stdio: "ignore", env: {} })) as typeof spawn;
    expect(await runAgentLauncher(["codex"], spawnFixture)).toBe(128 + constants.signals[signal]);
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });

  it.each([0, 7])("preserves an ordinary child exit status %s", async code => {
    const spawnFixture = (() => spawn(process.execPath, ["-e", `process.exit(${code})`],
      { stdio: "ignore", env: {} })) as typeof spawn;
    expect(await runAgentLauncher(["claude"], spawnFixture)).toBe(code);
  });

  it("propagates a failed spawn and releases its signal listener", async () => {
    const listeners = process.listenerCount("SIGINT");
    const spawnFixture = (() => spawn("/nonexistent-compactgate-test-agent", [], { env: {}, stdio: "ignore" })) as typeof spawn;
    await expect(runAgentLauncher(["codex"], spawnFixture)).rejects.toMatchObject({ code: "ENOENT" });
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });

  it("builds a process-local Codex Responses provider and preserves arguments", () => {
    const plan = buildCodexLaunch({
      serverUrl: "http://127.0.0.1:8123/",
      profileId: "codex-profile",
      env: { PATH: "/bin" },
      args: ["--model", "gpt-5.5", "prompt"]
    });

    expect(plan.command).toBe("codex");
    expect(plan.args.slice(-3)).toEqual(["--model", "gpt-5.5", "prompt"]);
    expect(plan.args).toContain('model_provider = "compactgate"');
    const provider = plan.args[3] ?? "";
    expect(provider).toContain('name = "OpenAI"');
    expect(provider).toContain('base_url = "http://127.0.0.1:8123/v1"');
    expect(provider).toContain('wire_api = "responses"');
    expect(provider).toContain("requires_openai_auth = false");
    expect(provider).toContain('"x-compactgate-profile" = "codex-profile"');
    expect(plan.env).toEqual({ PATH: "/bin" });
  });

  it("builds Claude settings JSON without writing user settings", () => {
    const plan = buildClaudeLaunch({
      serverUrl: "http://127.0.0.1:8123/v1",
      profileId: "claude-profile",
      env: {
        PATH: "/bin",
        ANTHROPIC_API_KEY: "old-key",
        ANTHROPIC_AUTH_TOKEN: "old-token",
        ANTHROPIC_BASE_URL: "https://old.example",
        ANTHROPIC_CUSTOM_HEADERS: "x-old: value"
      },
      args: ["--print", "hello"]
    });

    expect(plan.command).toBe("claude");
    expect(plan.args.slice(-2)).toEqual(["--print", "hello"]);
    const settings = JSON.parse(plan.args[1] ?? "{}") as { env?: Record<string, string> };
    expect(settings.env).toEqual({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:8123/anthropic",
      ANTHROPIC_AUTH_TOKEN: "compactgate-local",
      ANTHROPIC_CUSTOM_HEADERS: "x-compactgate-profile: claude-profile"
    });
    expect(plan.env).toEqual({ PATH: "/bin" });
  });

  it("parses launcher options and keeps the agent argument tail intact", () => {
    expect(parseAgentCommand([
      "codex",
      "--url=http://127.0.0.1:8123",
      "--profile",
      "profile-id",
      "--",
      "--profile",
      "agent-profile",
      "prompt"
    ])).toEqual({
      kind: "codex",
      options: {
        serverUrl: "http://127.0.0.1:8123",
        profileId: "profile-id"
      },
      args: ["--profile", "agent-profile", "prompt"]
    });
  });

  it("rejects flags missing a value and leaves lookalike flags as agent arguments", () => {
    expect(() => parseAgentCommand(["codex", "--url"])).toThrow("--url requires a value.");
    expect(() => parseAgentCommand(["codex", "--url="])).toThrow("--url requires a value.");
    expect(() => parseAgentCommand(["codex", "--profile"])).toThrow("--profile requires a value.");
    expect(() => parseAgentCommand(["codex", "--profile="])).toThrow("--profile requires a value.");
    // "=" inside the value survives; lookalikes and short flags stay positional.
    expect(parseAgentCommand(["codex", "--url=http://a?x=y"]).options.serverUrl)
      .toBe("http://a?x=y");
    expect(parseAgentCommand(["codex", "--urlfoo", "-m", "gpt"]).args)
      .toEqual(["--urlfoo", "-m", "gpt"]);
    expect(parseAgentCommand(["codex", "--url", "http://a", "-m", "gpt"]))
      .toEqual({
        kind: "codex",
        options: { serverUrl: "http://a", profileId: undefined },
        args: ["-m", "gpt"]
      });
  });

  it("rejects profile IDs that could inject another header", () => {
    expect(() => buildClaudeLaunch({
      profileId: "profile\r\nx-injected: true"
    })).toThrow("not a valid HTTP header value");
  });
});
