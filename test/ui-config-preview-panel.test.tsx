import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfigPreviewPanel } from "../src/ui/config/ConfigPreviewPanel.js";

describe("ConfigPreviewPanel", () => {
  it("labels inputs, distinguishes saved configuration and exposes pending state", () => {
    const markup = renderToStaticMarkup(<ConfigPreviewPanel
      isPreviewing
      previewMethod="POST"
      onMethodChange={() => undefined}
      previewPath="/v1/responses"
      previewBody="{}"
      previewHeaders="{}"
      preview={null}
      previewError={null}
      onPathChange={() => undefined}
      onBodyChange={() => undefined}
      onHeadersChange={() => undefined}
      onPreviewSubmit={() => undefined}
      onPreviewClear={() => undefined}
    />);
    expect(markup).toContain('for="preview-body"');
    expect(markup).toContain('for="preview-headers"');
    expect(markup).toContain('aria-busy="true"');
    expect(markup).toMatch(/disabled=""[^>]*>试算中/);
    expect(markup).toContain("取消试算");
    expect(markup).toContain('<form class="config-preview-inputs">');
    expect(markup).toContain('type="submit"');
    expect(markup).toContain("基于已保存的配置，不包含未保存草稿。");
  });

  it("shows the scheduled profile, Claude scene and pooled key details", () => {
    const claudeMarkup = renderToStaticMarkup(<ConfigPreviewPanel
      isPreviewing={false}
      previewMethod="POST"
      onMethodChange={() => undefined}
      previewPath="/anthropic/v1/messages"
      previewBody="{}"
      previewHeaders="{}"
      preview={{
        route: "claude",
        compaction_mode: null,
        detection_source: null,
        method: "POST",
        path: "/anthropic/v1/messages",
        upstream_url: "http://127.0.0.1:9102/v1/messages",
        upstream_host: "127.0.0.1:9102",
        ingress_protocol: "anthropic_messages",
        upstream_protocol: "anthropic_messages",
        translation_mode: "passthrough",
        source_model: "claude-haiku-4-5",
        target_model: "haiku-preview",
        body_rewritten: true,
        stream_removed: false,
        profile_id: "claude-pool",
        profile_name: "Claude Pool",
        profile_source: "scene",
        key_id: "ck1",
        key_label: "主密钥",
        key_selection_reason: "priority_fill",
        claude_scene: "background",
        scene_text_bytes: 1234
      }}
      previewError={null}
      onPathChange={() => undefined}
      onBodyChange={() => undefined}
      onHeadersChange={() => undefined}
      onPreviewSubmit={() => undefined}
      onPreviewClear={() => undefined}
    />);
    expect(claudeMarkup).toContain("档案选择");
    expect(claudeMarkup).toContain("<code>Claude Pool</code>");
    expect(claudeMarkup).toContain("场景路由");
    expect(claudeMarkup).toContain("Claude 场景");
    expect(claudeMarkup).toContain("<code>后台任务</code>");
    expect(claudeMarkup).toContain("文本 1234 bytes");
    expect(claudeMarkup).toContain("调度密钥");
    expect(claudeMarkup).toContain("<code>主密钥</code>");
    expect(claudeMarkup).toContain("优先级填充");

    const primaryMarkup = renderToStaticMarkup(<ConfigPreviewPanel
      isPreviewing={false}
      previewMethod="POST"
      onMethodChange={() => undefined}
      previewPath="/v1/responses"
      previewBody="{}"
      previewHeaders="{}"
      preview={{
        route: "primary",
        compaction_mode: null,
        detection_source: null,
        method: "POST",
        path: "/v1/responses",
        upstream_url: "http://127.0.0.1:9101/v1/responses",
        upstream_host: "127.0.0.1:9101",
        ingress_protocol: "openai_responses",
        upstream_protocol: "openai_responses",
        translation_mode: "passthrough",
        source_model: "gpt-5.5",
        target_model: "gpt-5.5",
        body_rewritten: false,
        stream_removed: false,
        profile_id: "preview-pool",
        profile_name: "Preview Pool",
        profile_selection_reason: "forced_profile",
        key_id: "k1",
        key_label: "主键"
      }}
      previewError={null}
      onPathChange={() => undefined}
      onBodyChange={() => undefined}
      onHeadersChange={() => undefined}
      onPreviewSubmit={() => undefined}
      onPreviewClear={() => undefined}
    />);
    expect(primaryMarkup).toContain("<code>Preview Pool</code>");
    expect(primaryMarkup).toContain("手动切换强制");
    expect(primaryMarkup).toContain("<code>主键</code>");
    expect(primaryMarkup).not.toContain("Claude 场景");
  });

  it("offers draft preview only with an unsaved draft and labels draft results", () => {
    const props = {
      isPreviewing: false,
      previewMethod: "POST" as const,
      onMethodChange: () => undefined,
      previewPath: "/v1/responses",
      previewBody: "{}",
      previewHeaders: "{}",
      preview: null,
      previewError: null,
      onPathChange: () => undefined,
      onBodyChange: () => undefined,
      onHeadersChange: () => undefined,
      onPreviewSubmit: () => undefined,
      onPreviewClear: () => undefined
    };
    const withoutDraft = renderToStaticMarkup(<ConfigPreviewPanel {...props} />);
    expect(withoutDraft).not.toContain("使用未保存草稿试算");

    const available = renderToStaticMarkup(<ConfigPreviewPanel {...props} draftAvailable includeDraft onIncludeDraftChange={() => undefined} />);
    expect(available).toContain("使用未保存草稿试算");
    expect(available).toContain('type="checkbox"');
    expect(available).toContain("将基于配置页未保存草稿试算");

    const draftResult = renderToStaticMarkup(<ConfigPreviewPanel
      {...props}
      draftAvailable
      includeDraft
      preview={{
        route: "primary",
        compaction_mode: null,
        detection_source: "path",
        method: "POST",
        path: "/v1/responses",
        upstream_url: "https://draft.synthetic.invalid/v1/responses",
        upstream_host: "draft.synthetic.invalid",
        ingress_protocol: "openai_responses",
        upstream_protocol: "openai_responses",
        translation_mode: "passthrough",
        source_model: "gpt-5.5",
        target_model: "gpt-5.5",
        body_rewritten: false,
        stream_removed: false,
        used_draft: true
      }}
    />);
    expect(draftResult).toContain("未保存草稿");
    expect(draftResult).toContain("基于配置页未保存草稿试算");
  });

  it("keeps request headers mounted and exposes them when a preview fails", () => {
    const markup = renderToStaticMarkup(<ConfigPreviewPanel
      isPreviewing={false}
      previewMethod="POST"
      onMethodChange={() => undefined}
      previewPath="/v1/responses"
      previewBody="{}"
      previewHeaders={'{"synthetic-header":"kept"}'}
      preview={null}
      previewError="Invalid synthetic header"
      onPathChange={() => undefined}
      onBodyChange={() => undefined}
      onHeadersChange={() => undefined}
      onPreviewSubmit={() => undefined}
      onPreviewClear={() => undefined}
    />);
    expect(markup).toContain('<details class="config-preview-headers" open="">');
    expect(markup).toContain("synthetic-header");
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("检查左侧输入后重试。");
  });
});
