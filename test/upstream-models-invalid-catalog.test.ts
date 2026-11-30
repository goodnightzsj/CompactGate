import { expect, it } from "vitest";
import { startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";
import { createUpstreamModelsLoader, type UpstreamModelsResponse } from "../src/ui/config/useUpstreamModels.js";

for (const scope of ["openai", "claude"]) {
  it.each([
    { name: "error-envelope", payload: { error: { type: "authentication_error", message: "Synthetic rejected catalogue" } } },
    { name: "error-with-data", payload: { error: { message: "synthetic-private-error" }, data: [] } },
    { name: "invalid-data", payload: { data: "synthetic-invalid" } },
    { name: "unrelated-json", payload: { status: "ok", service: "synthetic-management-api" } }
  ])(`reports malformed ${scope} catalogues as an error: $name`, async ({ payload }) => {
    let requests = 0;
    const upstream = await startUpstream((_req, res) => { requests++; writeJsonResponse(res, payload); });
    const app = await startApp(upstream.url, undefined, { claude: { primary: { base_url: upstream.url } } });
    const response = await fetch(`${app.url}/api/${scope}/models`);
    expect(response.status).toBe(200);
    const result = await response.json() as UpstreamModelsResponse;
    expect(requests).toBe(1);
    expect(JSON.stringify(result)).not.toContain("synthetic-private-error");
    const loader = createUpstreamModelsLoader(async () => result);
    const display = await loader.load(`/api/${scope}/models`);
    expect({ error: result.error, fetchState: display?.fetchState }).toEqual({
      error: expect.any(String), fetchState: "error"
    });
  });

  it.each([{ data: [] }, []])(`accepts legitimate empty ${scope} catalogues`, async payload => {
    const upstream = await startUpstream((_req, res) => writeJsonResponse(res, payload));
    const app = await startApp(upstream.url, undefined, { claude: { primary: { base_url: upstream.url } } });
    const response = await fetch(`${app.url}/api/${scope}/models`);
    expect(await response.json()).toMatchObject({ models: [], error: null });
  });
}
