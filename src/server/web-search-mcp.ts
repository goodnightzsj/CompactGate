import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { isRecord } from "../shared/records.js";
import type { WebSearchFallbackConfig, WebSearchMcpEndpoint } from "../shared/types.js";

export type SearchMcpEndpoint = WebSearchMcpEndpoint;
export type SearchMcpConfig = WebSearchFallbackConfig;

export interface SearchQuery {
  query: string;
  allowedDomains?: string[];
  blockedDomains?: string[];
}

export interface SearchResult {
  provider: "mysearch" | "tavily";
  text: string;
}

const PROVIDER_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_TOOL_PAGES = 20;

class SearchMcpFailure extends Error {}

export async function searchMcp(config: SearchMcpConfig, query: SearchQuery, signal: AbortSignal): Promise<SearchResult> {
  signal.throwIfAborted();
  if (typeof query.query !== "string" || !query.query.trim() || Buffer.byteLength(query.query) > 8192) {
    throw new Error("MCP search requires a nonempty query of at most 8192 bytes.");
  }
  const failures: Error[] = [];
  for (const provider of ["mysearch", "tavily"] as const) {
    try {
      const text = await searchProvider(config[provider], provider === "mysearch" ? "search" : "tavily_search", query, signal);
      signal.throwIfAborted();
      return { provider, text };
    } catch (error) {
      signal.throwIfAborted();
      failures.push(new Error(`${provider}: ${failureReason(error)}`));
    }
  }
  throw new AggregateError(failures, `MCP search failed: ${failures.map((failure) => failure.message).join("; ")}.`);
}

function failureReason(error: unknown): string {
  return error instanceof SearchMcpFailure ? error.message
    : error instanceof StreamableHTTPError && error.code ? `HTTP ${error.code}` : "request failed";
}

async function searchProvider(endpoint: SearchMcpEndpoint, defaultTool: string, query: SearchQuery, signal: AbortSignal): Promise<string> {
  if (!endpoint.url) throw new SearchMcpFailure("endpoint is not configured");
  let url: URL;
  try {
    url = new URL(endpoint.url);
  } catch {
    throw new SearchMcpFailure("endpoint URL is invalid");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new SearchMcpFailure("endpoint requires an HTTP(S) URL without credentials, query or fragment");
  }
  const headers: Record<string, string> = {};
  if (endpoint.authorization_env) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(endpoint.authorization_env)) {
      throw new SearchMcpFailure("authorization environment variable name is invalid");
    }
    const token = process.env[endpoint.authorization_env];
    if (!token?.trim()) throw new SearchMcpFailure("authorization environment variable is unset");
    headers.authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new SearchMcpFailure("timed out")), PROVIDER_TIMEOUT_MS);
  const providerSignal = AbortSignal.any([signal, controller.signal]);
  const options = { signal: providerSignal, timeout: PROVIDER_TIMEOUT_MS };
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers, redirect: "error" },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    fetch: async (input, init) => {
      const response = await fetch(input, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([providerSignal, ...(init?.signal ? [init.signal] : [])])
      });
      if (!response.body) return response;
      let bytes = 0;
      const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, stream) {
          bytes += chunk.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) {
            const error = new SearchMcpFailure("response exceeds the size limit");
            controller.abort(error);
            stream.error(error);
            return;
          }
          stream.enqueue(chunk);
        }
      }));
      return new Response(bounded, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
  });
  const client = new Client({ name: "compactgate-search", version: "1.0.0" });
  try {
    await client.connect(transport, options);
    const name = endpoint.tool_name || defaultTool;
    let cursor: string | undefined;
    const cursors = new Set<string>();
    let tool: Tool | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const listed = await client.listTools(cursor ? { cursor } : undefined, options);
      tool = listed.tools.find((candidate) => candidate.name === name);
      if (tool || !listed.nextCursor) break;
      if (cursors.has(listed.nextCursor)) throw new SearchMcpFailure("tool listing repeats a cursor");
      cursor = listed.nextCursor;
      cursors.add(cursor);
    }
    if (!tool) throw new SearchMcpFailure("configured search tool is not listed");
    const args = searchArguments(tool, query);
    const result = await client.callTool({ name, arguments: args }, CallToolResultSchema, options);
    return resultText(result);
  } catch (error) {
    if (controller.signal.reason instanceof SearchMcpFailure) throw controller.signal.reason;
    throw error;
  } finally {
    try {
      if (!providerSignal.aborted) await transport.terminateSession();
    } catch (error) {
      // Session disposal must not replace a completed tool result or its original failure.
      if (!signal.aborted) {
        const cause = controller.signal.reason instanceof SearchMcpFailure ? controller.signal.reason : error;
        console.warn(`[CompactGate] ${defaultTool} MCP session cleanup failed: ${failureReason(cause)}.`);
      }
    } finally {
      clearTimeout(deadline);
      controller.abort();
      try {
        await client.close();
      } finally {
        await transport.close();
      }
    }
  }
}

function searchArguments(tool: Tool, query: SearchQuery): Record<string, unknown> {
  const properties = tool.inputSchema.properties ?? {};
  if (!Object.hasOwn(properties, "query")) throw new SearchMcpFailure("search tool does not declare a query argument");
  const args: Record<string, unknown> = { query: query.query };
  for (const [name, domains] of [["include_domains", query.allowedDomains], ["exclude_domains", query.blockedDomains]] as const) {
    if (!domains?.length) continue;
    if (!Object.hasOwn(properties, name)) throw new SearchMcpFailure("search tool cannot preserve domain restrictions");
    args[name] = domains;
  }
  if (Object.hasOwn(properties, "max_results")) {
    const schema = properties.max_results;
    const minimum = isRecord(schema) && typeof schema.minimum === "number" ? schema.minimum : 1;
    const maximum = isRecord(schema) && typeof schema.maximum === "number" ? schema.maximum : 10;
    args.max_results = Math.max(minimum, Math.min(5, maximum));
    if ((args.max_results as number) > 10 || (args.max_results as number) < 1) {
      throw new SearchMcpFailure("search tool requires an unsupported result limit");
    }
  }
  try {
    if (new AjvJsonSchemaValidator().getValidator(tool.inputSchema)(args).valid) return args;
  } catch {
    throw new SearchMcpFailure("search tool input schema cannot be validated");
  }
  throw new SearchMcpFailure("search tool input schema does not accept the requested search");
}

function hasError(value: unknown): boolean {
  return isRecord(value) && (value.isError === true || value.success === false || value.ok === false
    || value.status === "error" || value.status === "failed" || Boolean(value.error));
}

function resultText(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result.content)) throw new SearchMcpFailure("search tool returned an invalid result");
  if (hasError(result) || hasError(result.structuredContent)) throw new SearchMcpFailure("search tool reported an error");
  const texts: string[] = [];
  for (const item of result.content) {
    if (!isRecord(item) || item.type !== "text" || typeof item.text !== "string") continue;
    let parsed: unknown;
    try { parsed = JSON.parse(item.text); } catch { /* Plain text is also a valid MCP result. */ }
    if (hasError(parsed)) throw new SearchMcpFailure("search tool reported an error");
    texts.push(item.text);
  }
  const text = isRecord(result.structuredContent) ? JSON.stringify(result.structuredContent)
    : texts.length ? texts.join("\n") : result.content.length === 0 ? "[]" : "";
  if (!text.trim()) throw new SearchMcpFailure("search tool returned no readable result");
  if (Buffer.byteLength(text) > MAX_RESULT_BYTES) throw new SearchMcpFailure("search result exceeds the size limit");
  return text;
}
