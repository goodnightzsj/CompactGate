import type { ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { resolveUpstreamAgent } from "../src/server/upstream-proxy-agent.js";
import { setEnv, startApp, startConnectProxy, startHttpsClaudeUpstream, waitForLogEntry } from "./helpers/server-test-utils.js";

describe("gzip footer arrives during bounded CONNECT drain", () => {
  it.each([false, true])("keeps the completed result and pooled connection with deferredFooter=%s", async deferredFooter => {
    for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"]) setEnv(key, "");
    setEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    const body = 'data: {"type":"response.completed","response":{"id":"resp_drain","status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":7}}}\n\n';
    const encoded = gzipSync(body);
    let posts = 0;
    let pending: ServerResponse | undefined;
    const upstream = await startHttpsClaudeUpstream((req, res) => {
      req.resume();
      req.once("end", () => {
        posts += 1;
        res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
        if (posts === 1) {
          pending = res;
          res.write(deferredFooter ? encoded.subarray(0, -8) : encoded);
        } else res.end(encoded);
      });
    });
    const proxy = await startConnectProxy();
    const app = await startApp(undefined, undefined, { primary: {
      base_url: upstream.url, api_key: "synthetic", proxy_url: proxy.url
    } });
    const send = () => fetch(`${app.url}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: '{"model":"synthetic","input":"hello","stream":true}'
    });
    const first = await send();
    const reader = first.body!.getReader();
    let text = "";
    while (!text.includes("response.completed")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Missing synthetic terminal.");
      text += new TextDecoder().decode(chunk.value);
    }
    await reader.cancel();
    const log = await waitForLogEntry(app.url, entry => entry.request_id === first.headers.get("x-compactgate-request-id"));
    pending!.end(deferredFooter ? encoded.subarray(-8) : undefined);
    const agent = resolveUpstreamAgent(new URL(upstream.url), proxy.url)!;
    if (log.stream_outcome === "success") await expect.poll(() => Object.values(agent.freeSockets).flat().length).toBe(1);
    expect(await (await send()).text()).toBe(body);
    expect.soft(log.stream_outcome).toBe("success");
    expect.soft(log.error_summary).toBeNull();
    expect.soft(proxy.connectTargets).toHaveLength(1);
    expect(posts).toBe(2);
  });
});
