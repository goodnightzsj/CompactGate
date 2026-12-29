import { describe, expect, it } from "vitest";
import type { RoutePreviewResponse } from "../src/shared/types.js";
import { postJson, startApp } from "./helpers/server-test-utils.js";

describe("route preview draft", () => {
  it("previews an unsaved draft without persisting it", async () => {
    const app = await startApp();
    const revision = app.config.revision;
    const draft = {
      compact: {
        base_url: "http://127.0.0.1:61234/v1",
        model_mode: "custom",
        model_override: "draft-compact-model"
      }
    };

    const draftResponse = await postJson(app.url, "/api/test-route", {
      path: "/v1/responses/compact",
      body: { model: "gpt-5.5" },
      draft,
      revision
    });
    expect(draftResponse.status).toBe(200);
    const draftPreview = (await draftResponse.json()) as RoutePreviewResponse;
    expect(draftPreview.used_draft).toBe(true);
    expect(draftPreview.target_model).toBe("draft-compact-model");
    expect(draftPreview.upstream_host).toBe("127.0.0.1:61234");

    // The draft preview neither persisted nor bumped the saved revision.
    expect(app.config.get().compact.base_url).toBe("http://127.0.0.1:1/v1");
    expect(app.config.get().compact.model_override).not.toBe("draft-compact-model");
    expect(app.config.revision).toBe(revision);

    const savedResponse = await postJson(app.url, "/api/test-route", {
      path: "/v1/responses/compact",
      body: { model: "gpt-5.5" }
    });
    const savedPreview = (await savedResponse.json()) as RoutePreviewResponse;
    expect(savedPreview.used_draft).toBeUndefined();
    expect(savedPreview.upstream_host).toBe("127.0.0.1:1");
    expect(savedPreview.target_model).not.toBe("draft-compact-model");
  });

  it("rejects missing revisions, stale revisions and invalid draft shapes", async () => {
    const app = await startApp();
    const revision = app.config.revision;

    const missing = await postJson(app.url, "/api/test-route", {
      path: "/v1/responses",
      draft: { compact: { model_override: "draft" } }
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({
      error: "test-route draft preview requires the saved config revision."
    });

    const invalidShape = await postJson(app.url, "/api/test-route", {
      path: "/v1/responses",
      draft: [],
      revision
    });
    expect(invalidShape.status).toBe(400);
    expect(await invalidShape.json()).toMatchObject({
      error: "test-route draft preview must be a JSON object."
    });

    const invalidValue = await postJson(app.url, "/api/test-route", {
      path: "/v1/responses",
      draft: { compact: { base_url: "not-a-url" } },
      revision
    });
    expect(invalidValue.status).toBe(400);

    await app.config.patch({ logging: { keep_recent: 42 } });
    const stale = await postJson(app.url, "/api/test-route", {
      path: "/v1/responses",
      draft: { compact: { model_override: "stale-draft" } },
      revision
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: expect.stringContaining("superseded revision")
    });
  });
});
