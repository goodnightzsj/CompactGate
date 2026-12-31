import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RoutePreviewResponse } from "../src/shared/types.js";
import { ConfigPreviewPanel } from "../src/ui/config/ConfigPreviewPanel.js";
import {
  buildRoutePreviewSummary,
  serializeRoutePreviewSummary
} from "../src/ui/config/route-preview-summary.js";
import { RouteRulesGrid } from "../src/ui/routes/RouteRulesGrid.js";

describe("route preview request ordering", () => {
  it("describes Remote V2 as using Primary model settings, not the untouched client model", () => {
    const markup = renderToStaticMarkup(createElement(RouteRulesGrid, {
      listen: "127.0.0.1:0", primaryHost: "primary.invalid", compactHost: "compact.invalid", claudePrimaryHost: "claude.invalid",
      currentModel: "overridden", compactModel: "summary", compactMode: "split", activeRoute: "compact",
      primaryProtocol: "openai_chat", compactProtocol: "openai_responses", claudeProtocol: "anthropic_messages",
      activeCompactionMode: "remote_v2", activeRouteSource: "preview"
    }));
    expect(markup).toContain("Remote V2 沿用 Primary 上游和模型设置");
    expect(markup).not.toContain("保留原始模型");
    expect(markup).toContain("OpenAI Chat · 模型：overridden");
    expect(markup).toContain('class="route-hit-marker is-preview"');
    expect(markup).toContain("预览命中");
    expect(markup).not.toContain("普通请求直通");
  });
  it("shows friendly protocol and translation labels", () => {
    const markup = renderToStaticMarkup(
      createElement(ConfigPreviewPanel, {
        isPreviewing: false,
        previewMethod: "POST",
        onMethodChange: () => undefined,
        previewPath: "/anthropic/v1/messages",
        previewBody: "{}",
        previewHeaders: "{}",
        preview: {
          route: "claude",
          compaction_mode: null,
          detection_source: "path",
          method: "POST",
          path: "/anthropic/v1/messages",
          upstream_url: "https://synthetic-user:synthetic-pass@openai.example/v1/responses?token=synthetic-query",
          upstream_host: "openai.example",
          ingress_protocol: "anthropic_messages",
          upstream_protocol: "openai_responses",
          translation_mode: "translate",
          source_model: "claude-opus-4-1",
          target_model: "gpt-5.5",
          body_rewritten: true,
          stream_removed: false
        },
        previewError: null,
        onPathChange: () => undefined,
        onBodyChange: () => undefined,
        onHeadersChange: () => undefined,
        onPreviewSubmit: () => undefined,
        onPreviewClear: () => undefined
      })
    );

    expect(markup).toContain("Claude 消息");
    expect(markup).toContain("/anthropic/v1/messages");
    expect(markup).toContain("Anthropic Messages (anthropic_messages)");
    expect(markup).toContain("OpenAI Responses (openai_responses)");
    expect(markup).toContain("协议转换 (translate)");
    expect(markup).toContain("https://openai.example/v1/responses");
    expect(markup).not.toContain("synthetic-pass");
    expect(markup).not.toContain("synthetic-query");
    expect(markup).toContain('aria-label="复制试算结果"');
    expect(markup).toContain("复制试算结果");
  });

  it("shows skipped candidates and includes them in the shareable summary", () => {
    const preview: RoutePreviewResponse = {
      route: "primary",
      compaction_mode: null,
      detection_source: null,
      method: "POST",
      path: "/v1/responses",
      upstream_url: "https://openai.example/v1/responses",
      upstream_host: "openai.example",
      ingress_protocol: "openai_responses",
      upstream_protocol: "openai_responses",
      translation_mode: "passthrough",
      source_model: "gpt-source",
      target_model: "gpt-source",
      body_rewritten: false,
      stream_removed: false,
      key_id: "k2",
      key_label: "beta",
      key_selection_reason: "priority_fill",
      skipped: [{ key_id: "k1", key_label: "alpha", reason: "local_rate_limited" }]
    };
    const markup = renderToStaticMarkup(createElement(ConfigPreviewPanel, {
      isPreviewing: false,
      previewMethod: "POST",
      onMethodChange: () => undefined,
      previewPath: "/v1/responses",
      previewBody: "{}",
      previewHeaders: "{}",
      preview,
      previewError: null,
      onPathChange: () => undefined,
      onBodyChange: () => undefined,
      onHeadersChange: () => undefined,
      onPreviewSubmit: () => undefined,
      onPreviewClear: () => undefined
    }));
    expect(markup).toContain("跳过候选");
    expect(markup).toContain("alpha · 本地限流已满");
    const summary = buildRoutePreviewSummary(preview, new Date("2026-12-30T00:00:00.000Z"));
    expect(summary.result.skipped).toEqual([
      { key_id: "k1", key_label: "alpha", reason: "local_rate_limited" }
    ]);
  });

  it("builds a shareable route preview summary without upstream URL credentials or query tokens", () => {
    const preview = {
      route: "claude" as const,
      compaction_mode: null,
      detection_source: "path" as const,
      method: "POST",
      path: "/anthropic/v1/messages",
      upstream_url: "https://synthetic-user:synthetic-pass@openai.example/v1/responses?token=synthetic-query",
      upstream_host: "openai.example",
      ingress_protocol: "anthropic_messages" as const,
      upstream_protocol: "openai_responses" as const,
      translation_mode: "translate" as const,
      source_model: "claude-opus-4-1",
      target_model: "gpt-5.5",
      body_rewritten: true,
      stream_removed: false,
      used_draft: true,
      profile_id: "profile-a",
      profile_name: "Synthetic Claude",
      profile_source: "scene" as const,
      profile_selection_reason: "priority" as const,
      key_id: "key-1",
      key_label: "primary",
      key_selection_reason: "priority_fill" as const,
      claude_scene: "long_context" as const,
      scene_text_bytes: 2048
    };
    const now = new Date("2026-12-30T00:00:00.000Z");
    expect(buildRoutePreviewSummary(preview, now)).toEqual({
      version: 1,
      generated_at: "2026-12-30T00:00:00.000Z",
      request: { method: "POST", path: "/anthropic/v1/messages" },
      result: {
        route: "claude",
        compaction_mode: null,
        detection_source: "path",
        upstream_origin: "https://openai.example",
        upstream_path: "/v1/responses",
        upstream_host: "openai.example",
        ingress_protocol: "anthropic_messages",
        upstream_protocol: "openai_responses",
        translation_mode: "translate",
        source_model: "claude-opus-4-1",
        target_model: "gpt-5.5",
        body_rewritten: true,
        stream_removed: false,
        used_draft: true,
        profile_id: "profile-a",
        profile_name: "Synthetic Claude",
        profile_source: "scene",
        profile_selection_reason: "priority",
        key_id: "key-1",
        key_label: "primary",
        key_selection_reason: "priority_fill",
        claude_scene: "long_context",
        scene_text_bytes: 2048
      }
    });
    const serialized = serializeRoutePreviewSummary(preview, now);
    expect(serialized).toContain('"upstream_path": "/v1/responses"');
    expect(serialized).not.toContain("synthetic-user");
    expect(serialized).not.toContain("synthetic-pass");
    expect(serialized).not.toContain("synthetic-query");
    expect(serialized).not.toContain("upstream_url");
  });
});
