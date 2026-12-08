import type { UpstreamProtocol } from "../shared/types.js";
import {
  isRecord,
  readTrimmedString,
  summaryForError
} from "./http-utils.js";
import {
  requestJson,
  UpstreamStatusError
} from "./upstream-json-client.js";

export type UpstreamModelsResponse = {
  models: string[];
  upstream_host: string;
  error: string | null;
};

// Relays may require the same client identity as ordinary OpenAI CLI traffic.
export const OPENAI_MODEL_CATALOG_HEADERS = { accept: "application/json", originator: "codex_cli_rs" };

type FetchUpstreamModelsOptions = {
  baseUrl: string;
  protocol: UpstreamProtocol;
  headers: Record<string, string>;
  proxyUrl?: string;
  timeoutMs: number;
  signal?: AbortSignal;
};

const MAX_CATALOG_PAGES = 100;

const COMPATIBILITY_PATH_SUFFIXES = [
  "/api/claudecode",
  "/api/anthropic",
  "/apps/anthropic",
  "/api/coding",
  "/claudecode",
  "/anthropic",
  "/step_plan",
  "/coding",
  "/claude"
] as const;

export async function fetchUpstreamModels({
  baseUrl,
  protocol,
  headers,
  proxyUrl,
  timeoutMs,
  signal
}: FetchUpstreamModelsOptions): Promise<UpstreamModelsResponse> {
  const upstreams = buildModelListUrls(baseUrl);
  const attempts: string[] = [];
  const readPage = catalogPageReader(headers, proxyUrl, performance.now() + timeoutMs, signal);

  for (const upstream of upstreams) {
    let found = false;
    try {
      const first = await readPage(upstream);
      found = true;
      return {
        models: protocol === "anthropic_messages"
          ? await readAnthropicCatalog(upstream, first, readPage) : extractModelIds(first),
        upstream_host: upstream.host,
        error: null
      };
    } catch (error) {
      attempts.push(`${upstream.pathname}: ${modelFetchError(error)}`);
      // A later-page error belongs to the established catalog; retrying another path can hide it.
      if (!found && isMissingModelEndpoint(error)) {
        continue;
      }

      return {
        models: [],
        upstream_host: upstream.host,
        error: `上游模型列表不可用：${modelFetchError(error)}`
      };
    }
  }

  return {
    models: [],
    upstream_host: upstreams[0]?.host ?? "",
    error: `上游模型列表不可用。已尝试 ${attempts.join("；")}`
  };
}

export function catalogPageReader(headers: Record<string, string>, proxyUrl: string | undefined, deadline: number, signal?: AbortSignal) {
  return (url: URL) => {
    signal?.throwIfAborted();
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error("Upstream JSON request timed out.");
    return requestJson(url, headers, remaining, { proxyUrl, signal });
  };
}

export async function readAnthropicCatalog(
  endpoint: URL, first: unknown, readPage: (url: URL) => Promise<unknown>,
  pageIds: (value: unknown) => string[] = extractModelIds
): Promise<string[]> {
  const url = new URL(endpoint);
  const cursors = new Set(url.searchParams.getAll("after_id"));
  const models = new Set<string>();
  let body = first;
  for (let page = 1; ; page++) {
    for (const id of pageIds(body)) models.add(id);
    if (!isRecord(body) || body.has_more !== true) return sortedModelIds(models);
    const cursor = body.last_id;
    if (typeof cursor !== "string" || !cursor.trim()) throw new Error("Anthropic model catalog is missing its next cursor.");
    if (cursors.has(cursor)) throw new Error("Anthropic model catalog repeated a cursor.");
    if (page >= MAX_CATALOG_PAGES) throw new Error(`Anthropic model catalog exceeded ${MAX_CATALOG_PAGES} pages.`);
    cursors.add(cursor);
    url.searchParams.set("after_id", cursor);
    body = await readPage(url);
  }
}

export function buildModelListUrls(baseUrl: string): URL[] {
  const base = new URL(baseUrl);
  base.hash = "";
  const basePath = trimTrailingSlashes(base.pathname);
  const candidates: URL[] = [];

  if (endsWithVersionSegment(basePath)) {
    candidates.push(withPath(base, `${basePath}/models`));
    if (!basePath.endsWith("/v1")) {
      candidates.push(withPath(base, `${basePath}/v1/models`));
    }
  } else {
    candidates.push(
      withPath(base, `${basePath}/v1/models`),
      withPath(base, `${basePath}/models`)
    );
  }

  const compatibilityRoot = stripCompatibilitySuffix(basePath);
  if (compatibilityRoot !== null) {
    candidates.push(
      withPath(base, `${compatibilityRoot}/v1/models`),
      withPath(base, `${compatibilityRoot}/models`)
    );
  }

  candidates.push(
    withPath(base, "/v1/models"),
    withPath(base, "/models")
  );

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = candidate.toString();
    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}

export function extractModelIds(value: unknown): string[] {
  const models = new Set<string>();
  collectModelIds(value, models);
  return sortedModelIds(models);
}

function collectModelIds(value: unknown, models: Set<string>): void {
  if (isRecord(value) && value.error != null) {
    throw new Error("Upstream model catalog contains an error response.");
  }
  const candidates = isRecord(value) && Array.isArray(value.data)
    ? value.data
    : Array.isArray(value)
      ? value
      : null;
  if (!candidates) throw new Error("Upstream model catalog must contain a model array.");

  for (const item of candidates) {
    const id = typeof item === "string"
      ? readTrimmedString(item)
      : isRecord(item)
        ? readTrimmedString(item.id) ?? readTrimmedString(item.name) ?? readTrimmedString(item.model)
        : null;
    if (id) {
      models.add(id);
    }
  }
}

function sortedModelIds(models: Set<string>): string[] {
  return [...models].sort((left, right) => left.localeCompare(right));
}

function withPath(base: URL, pathname: string): URL {
  const candidate = new URL(base);
  candidate.pathname = pathname.replace(/\/{2,}/g, "/") || "/";
  return candidate;
}

function trimTrailingSlashes(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "/" ? "" : trimmed;
}

function endsWithVersionSegment(pathname: string): boolean {
  return /\/v\d+$/.test(pathname);
}

function stripCompatibilitySuffix(pathname: string): string | null {
  for (const suffix of COMPATIBILITY_PATH_SUFFIXES) {
    if (pathname.endsWith(suffix)) {
      return pathname.slice(0, -suffix.length).replace(/\/+$/, "");
    }
  }

  return null;
}

function isMissingModelEndpoint(error: unknown): boolean {
  return error instanceof UpstreamStatusError && (error.status === 404 || error.status === 405);
}

function modelFetchError(error: unknown): string {
  if (error instanceof SyntaxError) return "Upstream model catalog was not valid JSON.";
  if (error instanceof UpstreamStatusError) {
    if (error.status === 401 || error.status === 403) {
      return `认证失败，状态码 ${error.status}`;
    }

    return `状态码 ${error.status}`;
  }

  return summaryForError(error);
}
