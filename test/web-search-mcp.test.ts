import { afterEach, describe, expect, it, vi } from "vitest";
import { searchMcp, type SearchMcpConfig, type SearchMcpEndpoint } from "../src/server/web-search-mcp.js";
import { captureBody, setEnv, startUpstream } from "./helpers/server-test-utils.js";

const searchSchema = {
  type: "object",
  properties: {
    query: { type: "string" },
    include_domains: { type: "array", items: { type: "string" } },
    exclude_domains: { type: "array", items: { type: "string" } },
    max_results: { type: "integer", minimum: 1, maximum: 10 }
  },
  required: ["query"],
  additionalProperties: false
};
const result = { content: [{ type: "text", text: JSON.stringify({ results: [{ title: "A source", url: "https://example.org", content: "Evidence" }] }) }] };

interface McpOptions {
  name?: string;
  schema?: Record<string, unknown>;
  result?: unknown;
  status?: number;
  paginated?: boolean;
  sse?: boolean;
  hang?: boolean;
  called?: () => void;
  deleteStatus?: number | "hang";
  deleting?: () => void;
}

async function startMcp(options: McpOptions = {}) {
  const calls: { method: string; params?: Record<string, unknown>; authorization?: string }[] = [];
  let terminated = false;
  const upstream = await startUpstream(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(405).end();
      return;
    }
    if (req.method === "DELETE") {
      terminated = true;
      options.deleting?.();
      if (options.deleteStatus !== "hang") res.writeHead(options.deleteStatus ?? 200).end("cleanup-secret-should-not-escape");
      return;
    }
    const message = JSON.parse(await captureBody(req)) as { id?: number; method: string; params?: Record<string, unknown> };
    calls.push({ ...message, authorization: req.headers.authorization });
    if (message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let value: unknown;
    if (message.method === "initialize") {
      value = { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "synthetic-search", version: "1.0" } };
    } else if (message.method === "tools/list") {
      value = options.paginated && !message.params?.cursor ? { tools: [], nextCursor: "page-2" }
        : { tools: [{ name: options.name ?? "search", inputSchema: options.schema ?? searchSchema }] };
    } else if (message.method === "tools/call") {
      options.called?.();
      if (options.hang) return;
      if (options.status) {
        res.writeHead(options.status).end("upstream-secret-should-not-escape");
        return;
      }
      value = options.result ?? result;
    } else {
      res.writeHead(400).end();
      return;
    }
    const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: value });
    const sse = options.sse && message.method === "tools/call";
    res.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json", "mcp-session-id": "synthetic-session" });
    res.end(sse ? `event: message\ndata: ${body}\n\n` : body);
  });
  return { url: upstream.url, calls, get terminated() { return terminated; } };
}

function endpoint(url = "", extra: Partial<SearchMcpEndpoint> = {}): SearchMcpEndpoint {
  return { url, authorization_env: "", tool_name: "", ...extra };
}

function config(mysearch = endpoint(), tavily = endpoint()): SearchMcpConfig {
  return { mysearch, tavily };
}

const query = { query: "current documentation" };
const freshSignal = () => new AbortController().signal;
afterEach(() => vi.restoreAllMocks());

describe("searchMcp", () => {
  it("initializes real MCP, discovers a paginated tool and uses MySearch before Tavily", async () => {
    const first = await startMcp({ paginated: true });
    const second = await startMcp({ name: "tavily_search" });
    setEnv("COMPACTGATE_TEST_SEARCH_TOKEN", "synthetic-search-token");
    const found = await searchMcp(config(endpoint(first.url, { authorization_env: "COMPACTGATE_TEST_SEARCH_TOKEN" }), endpoint(second.url)), query, freshSignal());
    expect(found).toEqual({ provider: "mysearch", text: result.content[0].text });
    expect(first.calls.map((call) => call.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list", "tools/call"]);
    expect(first.calls.at(-1)?.params).toEqual({ name: "search", arguments: { query: query.query, max_results: 5 } });
    expect(first.calls.every((call) => call.authorization === "Bearer synthetic-search-token")).toBe(true);
    expect(first.terminated).toBe(true);
    expect(second.calls).toEqual([]);
  });

  it.each([405, 404, 500])("keeps successful search results when session cleanup returns %i", async deleteStatus => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await startMcp({ deleteStatus });
    const second = await startMcp({ name: "tavily_search", deleteStatus });
    expect(await searchMcp(config(endpoint(first.url), endpoint(second.url)), query, freshSignal()))
      .toEqual({ provider: "mysearch", text: result.content[0].text });
    expect(first.terminated).toBe(true);
    expect(second.calls).toEqual([]);
    expect(warnings).toHaveBeenCalledTimes(deleteStatus === 405 ? 0 : 1);
    expect(JSON.stringify(warnings.mock.calls)).not.toContain("cleanup-secret");
    expect(JSON.stringify(warnings.mock.calls)).not.toContain(first.url);
  });

  it.each([false, true])("handles cleanup cancellation without searching again (caller abort=%s)", async callerAbort => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let markDeleting!: () => void;
    const deleting = new Promise<void>(resolve => { markDeleting = resolve; });
    const first = await startMcp({ deleteStatus: "hang", deleting: markDeleting });
    const second = await startMcp({ name: "tavily_search" });
    const timers = vi.spyOn(globalThis, "setTimeout");
    const controller = new AbortController();
    const pending = searchMcp(config(endpoint(first.url), endpoint(second.url)), query, controller.signal);
    const settled = callerAbort ? expect(pending).rejects.toMatchObject({ name: "AbortError" })
      : expect(pending).resolves.toEqual({ provider: "mysearch", text: result.content[0].text });
    await deleting;
    if (callerAbort) controller.abort();
    else {
      const deadline = timers.mock.calls.find(([, timeout]) => timeout === 15_000);
      expect(deadline).toBeDefined();
      deadline![0]();
    }
    await settled;
    expect(second.calls).toEqual([]);
  });

  it.each([
    { isError: true, content: [{ type: "text", text: "synthetic provider failure" }] },
    { structuredContent: { error: "synthetic provider failure" }, content: [] },
    { content: [{ type: "text", text: JSON.stringify({ ok: false, message: "synthetic provider failure" }) }] }
  ])("falls back to Tavily when MySearch reports a tool error: %j", async (failedResult) => {
    const first = await startMcp({ result: failedResult });
    const second = await startMcp({ name: "tavily_search", sse: true });
    const found = await searchMcp(config(endpoint(first.url), endpoint(second.url)), query, freshSignal());
    expect(found).toEqual({ provider: "tavily", text: result.content[0].text });
    expect(first.terminated).toBe(true);
    expect(second.calls.at(-1)?.params?.name).toBe("tavily_search");
    expect(second.terminated).toBe(true);
  });

  it("reports both failures without returning server error bodies, endpoint URLs or tokens", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await startMcp({ status: 503, deleteStatus: 500 });
    const second = await startMcp({ name: "tavily_search", status: 401, deleteStatus: 500 });
    const error = await searchMcp(config(endpoint(first.url), endpoint(second.url)), query, freshSignal()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    const aggregate = error as AggregateError;
    expect(aggregate.message).toBe("MCP search failed: mysearch: HTTP 503; tavily: HTTP 401.");
    expect(aggregate.errors.map((failure: Error) => failure.message)).toEqual(["mysearch: HTTP 503", "tavily: HTTP 401"]);
    expect(String(error)).not.toContain(first.url);
    expect(String(error)).not.toContain("upstream-secret");
  });

  it.each([
    { content: [{ type: "text", text: '{"results":[]}' }] },
    { structuredContent: { results: [] }, content: [] },
    { content: [] }
  ])("accepts a valid empty search without trying Tavily: %j", async (empty) => {
    const first = await startMcp({ result: empty });
    const second = await startMcp({ name: "tavily_search" });
    const found = await searchMcp(config(endpoint(first.url), endpoint(second.url)), query, freshSignal());
    expect(found.provider).toBe("mysearch");
    expect(JSON.parse(found.text)).toEqual("structuredContent" in empty || empty.content.length ? { results: [] } : []);
    expect(second.calls).toEqual([]);
  });

  it("preserves domain restrictions and uses the configured tool name", async () => {
    const first = await startMcp({ name: "custom_search" });
    await searchMcp(config(endpoint(first.url, { tool_name: "custom_search" })), {
      ...query, allowedDomains: ["docs.example.org"], blockedDomains: ["ads.example.org"]
    }, freshSignal());
    expect(first.calls.at(-1)?.params).toEqual({
      name: "custom_search",
      arguments: { query: query.query, max_results: 5, include_domains: ["docs.example.org"], exclude_domains: ["ads.example.org"] }
    });
  });

  it.each([
    { type: "object", properties: {}, required: [] },
    { type: "object", properties: { query: { type: "string" }, credential: { type: "string" } }, required: ["query", "credential"] },
    { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
  ])("does not call tools that cannot represent the requested query and filters: %j", async (schema) => {
    const first = await startMcp({ schema });
    const second = await startMcp({ name: "tavily_search" });
    const found = await searchMcp(config(endpoint(first.url), endpoint(second.url)), { ...query, allowedDomains: ["example.org"] }, freshSignal());
    expect(found.provider).toBe("tavily");
    expect(first.calls.some((call) => call.method === "tools/call")).toBe(false);
  });

  it("rejects undeclared required arguments even without domain filters", async () => {
    const first = await startMcp({ schema: { ...searchSchema, required: ["query", "credential"] } });
    const second = await startMcp({ name: "tavily_search" });
    expect((await searchMcp(config(endpoint(first.url), endpoint(second.url)), query, freshSignal())).provider).toBe("tavily");
    expect(first.calls.some((call) => call.method === "tools/call")).toBe(false);
  });

  it("bounds tool results and HTTP streaming responses before trying Tavily", async () => {
    const first = await startMcp({ result: { content: [{ type: "text", text: "x".repeat(1024 * 1024 + 1) }] }, sse: true });
    const second = await startMcp({ name: "tavily_search" });
    expect((await searchMcp(config(endpoint(first.url), endpoint(second.url)), query, freshSignal())).provider).toBe("tavily");
  });

  it("does not send credential-bearing endpoint URLs", async () => {
    const first = await startMcp();
    const second = await startMcp({ name: "tavily_search" });
    expect((await searchMcp(config(endpoint(`${first.url}?api_key=synthetic-secret`), endpoint(second.url)), query, freshSignal())).provider).toBe("tavily");
    expect(first.calls).toEqual([]);
  });

  it("cancels the in-flight provider without calling Tavily", async () => {
    const controller = new AbortController();
    let markCalled!: () => void;
    const called = new Promise<void>((resolve) => { markCalled = resolve; });
    const first = await startMcp({ hang: true, called: markCalled });
    const second = await startMcp({ name: "tavily_search" });
    const pending = searchMcp(config(endpoint(first.url), endpoint(second.url)), query, controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await called;
    controller.abort();
    await rejected;
    expect(second.calls).toEqual([]);
  });

  it("gives Tavily its own timeout budget after a stalled MySearch request", async () => {
    let markCalled!: () => void;
    const called = new Promise<void>((resolve) => { markCalled = resolve; });
    const first = await startMcp({ hang: true, called: markCalled });
    const second = await startMcp({ name: "tavily_search" });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const pending = searchMcp(config(endpoint(first.url), endpoint(second.url)), query, freshSignal());
      await called;
      const deadline = timers.mock.calls.find(([, timeout]) => timeout === 15_000);
      expect(deadline).toBeDefined();
      deadline![0]();
      expect((await pending).provider).toBe("tavily");
      expect(second.terminated).toBe(true);
    } finally {
      timers.mockRestore();
    }
  });
});
