import net from "node:net";
import { getEventListeners, once } from "node:events";
import { expect, it } from "vitest";
import { requestJson } from "../src/server/upstream-json-client.js";
import { resolveUpstreamAgent, retainUpstreamProxyAgents } from "../src/server/upstream-proxy-agent.js";
import { startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it("does not send a pre-cancelled request and detaches cancellation after success", async () => {
  let calls = 0;
  const upstream = await startUpstream((_req, res) => { calls++; writeJsonResponse(res, { ok: true }); });
  const target = new URL(upstream.url);
  const controller = new AbortController();
  controller.abort(new Error("synthetic cancellation"));
  await expect(requestJson(target, {}, 5000, { signal: controller.signal })).rejects.toBe(controller.signal.reason);
  const active = new AbortController();
  await expect(requestJson(target, {}, 5000, { signal: active.signal })).resolves.toEqual({ ok: true });
  expect(getEventListeners(active.signal, "abort")).toHaveLength(0);
  active.abort();
  expect(calls).toBe(1);
});

it.each(["headers", "body"])("cancels JSON while waiting for %s", async phase => {
  let entered!: () => void;
  const requested = new Promise<void>(resolve => { entered = resolve; });
  let closed = false;
  const upstream = await startUpstream((_req, res) => {
    res.once("close", () => { closed = true; });
    if (phase === "body") res.write('{"data":');
    entered();
  });
  const controller = new AbortController();
  const result = requestJson(new URL(upstream.url), {}, 5000, { signal: controller.signal }).catch(error => error);
  await requested;
  controller.abort(new Error("synthetic cancellation"));
  expect(await result).toBe(controller.signal.reason);
  await expect.poll(() => closed).toBe(true);
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it.each(["CONNECT", "TLS"])("cancels a pending %s without retiring the shared agent", async phase => {
  let entered!: () => void;
  const requested = new Promise<void>(resolve => { entered = resolve; });
  const sockets = new Set<net.Socket>();
  const proxy = net.createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.once("data", () => {
      if (phase === "TLS") {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        socket.once("data", entered);
      } else entered();
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  const target = new URL("https://synthetic.invalid/models");
  const releaseAgents = retainUpstreamProxyAgents();
  const agent = resolveUpstreamAgent(target, proxyUrl);
  const controller = new AbortController();
  try {
    const result = requestJson(target, {}, 5000, { proxyUrl, signal: controller.signal }).catch(error => error);
    await requested;
    controller.abort(new Error("synthetic cancellation"));
    expect(await result).toBe(controller.signal.reason);
    await expect.poll(() => sockets.size).toBe(0);
    expect(resolveUpstreamAgent(target, proxyUrl)).toBe(agent);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  } finally {
    controller.abort();
    releaseAgents();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  }
});
