import { expect, it, vi } from "vitest";
import { fetchUpstreamModels } from "../src/server/upstream-models.js";
import { startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each(["anthropic_messages", "openai_responses", "openai_chat"] as const)("both Studio scopes use only %s pagination", async upstream_protocol => {
  const paths: string[] = [];
  const upstream = await startUpstream((req, res) => {
    paths.push(req.url!);
    const url = new URL(req.url!, "http://fixture.invalid");
    if (url.pathname !== "/tenant/models") return writeJsonResponse(res, {}, 404);
    writeJsonResponse(res, url.searchParams.has("after_id")
      ? { data: ["a", "z"], has_more: false }
      : { data: ["z"], has_more: true, last_id: "cursor /+", next_url: "/ignored" });
  });
  const route = { base_url: new URL("/tenant?tag=keep", upstream.url).href, upstream_protocol };
  const app = await startApp(route.base_url, undefined, { primary: route, claude: { primary: route } });
  for (const scope of ["openai", "claude"]) {
    paths.length = 0;
    const result = await (await fetch(`${app.url}/api/${scope}/models`)).json();
    const paged = upstream_protocol === "anthropic_messages";
    expect(result).toMatchObject({ error: null, models: paged ? ["a", "z"] : ["z"] });
    expect(paths).toEqual(["/tenant/v1/models?tag=keep", "/tenant/models?tag=keep",
      ...(paged ? ["/tenant/models?tag=keep&after_id=cursor+%2F%2B"] : [])]);
  }
});

it.each(["missing", "repeated", "404", "500", "error envelope", "endless"])("never returns a partial catalog on %s", async fault => {
  let reads = 0;
  const upstream = await startUpstream((_req, res) => {
    reads++;
    if (reads > 1 && (fault === "404" || fault === "500")) return writeJsonResponse(res, {}, Number(fault));
    if (reads > 1 && fault === "error envelope") return writeJsonResponse(res, { error: "synthetic" });
    if (reads > 101) return writeJsonResponse(res, {}, 500);
    writeJsonResponse(res, { data: ["partial"], has_more: true,
      last_id: fault === "missing" ? "  " : fault === "endless" ? String(reads) : "same" });
  });
  const result = await fetchUpstreamModels({ baseUrl: upstream.url, headers: {}, protocol: "anthropic_messages", timeoutMs: 5000 });
  expect(result.models).toEqual([]);
  if (fault === "404" || fault === "500") expect(result.error).toContain(fault);
  else expect(result.error).toBeTruthy();
  if (fault === "endless") expect(reads).toBeLessThanOrEqual(100);
  else expect(reads).toBe(fault === "missing" ? 1 : 2);
});

it("shares a deadline across initial endpoint selection and subsequent pages", async () => {
  let now = 0;
  let reads = 0;
  const upstream = await startUpstream((_req, res) => {
    now += 600;
    if (++reads === 1) return writeJsonResponse(res, {}, 404);
    writeJsonResponse(res, { data: ["fixture"], has_more: reads === 2, last_id: "next" });
  });
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  try {
    const result = await fetchUpstreamModels({ baseUrl: upstream.url, headers: {}, protocol: "anthropic_messages", timeoutMs: 1000 });
    expect(result.models).toEqual([]);
    expect(result.error).toMatch(/timed out/i);
    expect(reads).toBe(2);
  } finally { clock.mockRestore(); }
});
