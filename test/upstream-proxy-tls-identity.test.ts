import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { X509Certificate } from "node:crypto";
import type { Duplex } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { requestJson } from "../src/server/upstream-json-client.js";
import { retainUpstreamProxyAgents } from "../src/server/upstream-proxy-agent.js";
import { startHttpsClaudeUpstream } from "./helpers/server-test-upstreams.js";
import { close, listen } from "./helpers/server-test-lifecycle.js";
import { LOCALHOST_CERT } from "./helpers/server-tls.js";

describe("CONNECT certificate identity", () => {
  it.each(["localhost", "127.0.0.1", "192.0.2.1", "wrong.example"])("checks the requested target %s against the certificate", async target => {
    const connect = tls.connect;
    const trustedConnect = vi.spyOn(tls, "connect").mockImplementation(((options: tls.ConnectionOptions, callback?: () => void) =>
      connect({ ...options, ca: LOCALHOST_CERT }, callback)) as typeof tls.connect);
    const release = retainUpstreamProxyAgents();
    const sockets = new Set<Duplex>();
    const upstream = await startHttpsClaudeUpstream((_req, res) => res.end('{"ok":true}'));
    const upstreamUrl = new URL(upstream.url);
    const proxy = http.createServer();
    proxy.on("connect", (_req, client, head) => {
      sockets.add(client);
      const remote = net.connect(Number(upstreamUrl.port), "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) remote.write(head);
        remote.pipe(client);
        client.pipe(remote);
      });
      sockets.add(remote);
      client.on("error", () => remote.destroy());
      remote.on("error", () => client.destroy());
    });
    await listen(proxy);
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Missing proxy address");
    try {
      const identityError = tls.checkServerIdentity(target, new X509Certificate(LOCALHOST_CERT).toLegacyObject());
      expect(Boolean(identityError)).toBe(!["localhost", "127.0.0.1"].includes(target));
      const response = requestJson(new URL(`https://${target}:${upstreamUrl.port}`), {}, 1000, {
        proxyUrl: `http://127.0.0.1:${address.port}`
      });
      if (identityError) await expect(response).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
      else await expect(response).resolves.toEqual({ ok: true });
    } finally {
      release();
      for (const socket of sockets) socket.destroy();
      await close(proxy);
      trustedConnect.mockRestore();
    }
  });
});
