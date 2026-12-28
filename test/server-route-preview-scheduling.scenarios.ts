import { describe, expect, it } from "vitest";
import type { HealthResponse, PublicConfig, RoutePreviewResponse } from "../src/shared/types.js";
import { fetchJson, startApp } from "./helpers/server-test-utils.js";

const JSON_HEADERS = { "content-type": "application/json" };

describe("route preview scheduling results", () => {
  it("reports the selected Primary profile and pooled key without leaking key values", async () => {
    const app = await startApp();
    const save = await fetch(`${app.url}/api/config/profiles`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        scope: "codex",
        name: "Preview Pool",
        config: {
          primary: {
            base_url: "http://127.0.0.1:9101/v1",
            api_key: "",
            api_key_env: "",
            api_keys: [
              { id: "k1", label: "主密钥", api_key: "sk-preview-1", enabled: true, priority: 10 },
              { id: "k2", label: "备用", api_key: "sk-preview-2", enabled: true, priority: 0 }
            ]
          },
          compact: { upstream_mode: "primary" }
        }
      })
    });
    expect(save.status).toBe(200);
    const saved = await save.json() as PublicConfig;
    const profileId = saved.profile_scopes.codex.profiles.find((profile) => profile.name === "Preview Pool")?.id;
    expect(profileId).toBeTruthy();
    const apply = await fetch(`${app.url}/api/config/profiles/apply`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ scope: "codex", profile_id: profileId })
    });
    expect(apply.status).toBe(200);

    const { body: automatic } = await fetchJson<RoutePreviewResponse>(
      `${app.url}/api/test-route`,
      "POST",
      { path: "/v1/responses", body: { model: "synthetic", input: "preview" } }
    );
    expect(automatic).toMatchObject({
      route: "primary",
      profile_id: profileId,
      profile_name: "Preview Pool",
      profile_selection_reason: "forced_profile",
      key_id: "k1",
      key_label: "主密钥"
    });
    expect(JSON.stringify(automatic)).not.toContain("sk-preview-");

    const { body: explicit } = await fetchJson<RoutePreviewResponse>(
      `${app.url}/api/test-route`,
      "POST",
      {
        path: "/v1/responses",
        headers: { "x-compactgate-profile": profileId },
        body: { model: "synthetic", input: "preview explicit" }
      }
    );
    expect(explicit).toMatchObject({
      profile_id: profileId,
      profile_name: "Preview Pool",
      profile_source: "explicit",
      profile_selection_reason: "explicit_profile"
    });
    expect(explicit.key_id).toBeUndefined();
    expect(explicit.key_label).toBeUndefined();
  });

  it("reports Claude scene/profile and a read-only pooled key preview", async () => {
    const app = await startApp();
    const save = await fetch(`${app.url}/api/config/profiles`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        scope: "claude",
        name: "Claude Pool",
        config: {
          claude: {
            primary: {
              base_url: "http://127.0.0.1:9102/v1",
              api_key: "",
              api_key_env: "",
              key_strategy: "fill_first",
              api_keys: [
                { id: "ck1", label: "主密钥", api_key: "sk-claude-1", enabled: true, priority: 10 },
                { id: "ck2", label: "备用", api_key: "sk-claude-2", enabled: true, priority: 0 }
              ]
            }
          }
        }
      })
    });
    expect(save.status).toBe(200);
    const saved = await save.json() as PublicConfig;
    const profileId = saved.profile_scopes.claude.profiles.find((profile) => profile.name === "Claude Pool")?.id;
    expect(profileId).toBeTruthy();
    const patch = await fetch(`${app.url}/api/config`, {
      method: "PATCH",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        claude: { scene_map: { background: { profile_id: profileId, model: "haiku-preview" } } }
      })
    });
    expect(patch.status).toBe(200);

    const { body: scenePreview } = await fetchJson<RoutePreviewResponse>(
      `${app.url}/api/test-route`,
      "POST",
      {
        path: "/anthropic/v1/messages",
        body: {
          model: "claude-haiku-4-5",
          max_tokens: 16,
          messages: [{ role: "user", content: "preview background" }]
        }
      }
    );
    expect(scenePreview).toMatchObject({
      route: "claude",
      profile_id: profileId,
      profile_name: "Claude Pool",
      profile_source: "scene",
      claude_scene: "background",
      target_model: "haiku-preview",
      key_id: "ck1",
      key_label: "主密钥",
      key_selection_reason: "priority_fill"
    });
    expect(scenePreview.scene_text_bytes).toBeGreaterThan(0);
    expect(JSON.stringify(scenePreview)).not.toContain("sk-claude-");

    const { body: explicitPreview } = await fetchJson<RoutePreviewResponse>(
      `${app.url}/api/test-route`,
      "POST",
      {
        path: "/anthropic/v1/messages",
        headers: { "x-compactgate-profile": profileId },
        body: {
          model: "claude-sonnet-4-6",
          max_tokens: 16,
          messages: [{ role: "user", content: "preview explicit" }]
        }
      }
    );
    expect(explicitPreview).toMatchObject({
      profile_id: profileId,
      profile_name: "Claude Pool",
      profile_source: "explicit",
      claude_scene: "default",
      key_id: "ck1",
      key_label: "主密钥",
      key_selection_reason: "priority_fill"
    });

    const { body: health } = await fetchJson<HealthResponse>(`${app.url}/api/health`, "GET");
    const keys = health.claude_scheduling.profiles.find((profile) => profile.profile_id === profileId)?.keys ?? [];
    expect(keys.map((key) => ({ id: key.key_id, in_flight: key.in_flight, successes: key.successes }))).toEqual([
      { id: "ck1", in_flight: 0, successes: 0 },
      { id: "ck2", in_flight: 0, successes: 0 }
    ]);
  });
});
