import net from "node:net";
import { once } from "node:events";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { ClientIdentityStore } from "../src/server/client-identity-store.js";
import { CodexVersionMonitor } from "../src/server/codex-version.js";
import { createCompactGateServer, createRequestLogger } from "../src/server/http.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";
import { listen } from "./helpers/server-test-lifecycle.js";

it.each(["http", "upgrade", "upgrade-error"])("releases %s sockets and drains resources", async kind => {
  const dir = await makeConfigDir();
  const config = await ConfigStore.load(path.join(dir, "config.json"));
  const identity = new ClientIdentityStore({ statePath: path.join(dir, "identity.json"), fetchLatestVersion: async () => null });
  const logger = createRequestLogger(config);
  const server = await createCompactGateServer(config, logger, undefined, undefined, undefined,
    new CodexVersionMonitor({ probe: () => null }), identity);
  await listen(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected fixture TCP server");
  const closeLogger = vi.spyOn(logger, "close");
  const client = net.connect({ port: address.port, host: "127.0.0.1", allowHalfOpen: true });
  const errorHandled = kind === "upgrade-error" ? new Promise<void>((resolve, reject) => {
    server.once("upgrade", (_req, socket) => {
      try {
        // A socket can fail while the rejection is being written.
        socket.emit("error", new Error("synthetic write failure"));
        expect(socket.destroyed).toBe(true);
        resolve();
      } catch (error) { reject(error); }
    });
  }) : Promise.resolve();
  let headers = "";
  client.on("data", chunk => { headers += chunk.toString(); });
  const ended = once(client, "end");
  try {
    await once(client, "connect");
    client.write(kind === "http"
      ? "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
      : "GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    await errorHandled;
    await ended;
    expect(headers.split("\r\n")[0]).toBe(kind === "http" ? "HTTP/1.1 200 OK" : "HTTP/1.1 426 Upgrade Required");
    expect(client.writableEnded).toBe(false);
    let drained = false;
    const shutdown = server.shutdown(20).then(() => { drained = true; });
    await vi.waitFor(() => expect(drained).toBe(true), { timeout: 1000, interval: 10 });
    await shutdown;
    expect(closeLogger).toHaveBeenCalledOnce();
  } finally {
    client.destroy();
    await server.shutdown(20);
    closeLogger.mockRestore();
  }
});
