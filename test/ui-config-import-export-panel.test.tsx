import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ConfigImportExportPanel } from "../src/ui/config/ConfigImportExportPanel.js";

it("keeps the complete-backup sensitivity and unsaved-draft boundary beside export", () => {
  const markup = renderToStaticMarkup(<ConfigImportExportPanel config={null} importCandidate={null}
    importState="idle" importError={null} importSubmission={null}
    importPreview={null} importPreviewState="idle" importPreviewError={null}
    onFileChange={() => {}} onExportConfig={() => {}}
    onExportSavedConfig={() => {}} onConfirmImport={() => {}} onClearImport={() => {}}
    onRetryImportPreview={() => {}} />);
  expect(markup).toContain("导出完整备份");
  expect(markup).toContain("仅导出已保存配置");
  expect(markup).toContain("包含已保存配置和当前未保存草稿");
  expect(markup).toContain("可能含直填 API key");
  expect(markup).toContain("OAuth 仅含连接引用，不含授权令牌");
  expect(markup).toMatch(/aria-describedby="[^"]+-export-note"/);
  expect(markup).toContain('class="config-portable-grid is-awaiting-file"');
  expect(markup).not.toContain("确认覆盖当前配置");
});

it("shows the import preview diff and error retry beside the candidate summary", () => {
  const candidate = {
    fileName: "import.json",
    sizeBytes: 120,
    config: { logging: { keep_recent: 42 } },
    summary: {
      listen: "127.0.0.1:7865",
      codexPrimaryHost: "upstream.example",
      codexCompactHost: "upstream.example",
      claudePrimaryHost: "默认或未声明",
      codexProfileCount: 1,
      claudeProfileCount: 0,
      presetCount: 0,
      keepRecent: 42,
      hasDirectApiKeys: false
    }
  };
  const base = {
    config: null,
    importCandidate: candidate,
    importState: "ready" as const,
    importError: null,
    importSubmission: null,
    onFileChange: () => {},
    onExportConfig: () => {},
    onExportSavedConfig: () => {},
    onConfirmImport: () => {},
    onClearImport: () => {},
    onRetryImportPreview: () => {}
  };
  const ready = renderToStaticMarkup(<ConfigImportExportPanel
    {...base}
    importPreview={{
      changes: [
        { path: "logging.keep_recent", label: "日志 · 每页条数", current: "50", backup: "42" }
      ],
      truncated: false
    }}
    importPreviewState="ready"
    importPreviewError={null}
  />);
  expect(ready).toContain("与当前已保存配置的差异");
  expect(ready).toContain("日志 · 每页条数");
  expect(ready).toContain("导入后使用文件值");
  expect(ready).toContain("<dt>导入文件</dt><dd>42</dd>");

  const loading = renderToStaticMarkup(<ConfigImportExportPanel
    {...base}
    importPreview={null}
    importPreviewState="loading"
    importPreviewError={null}
  />);
  expect(loading).toContain("正在计算与当前已保存配置的差异");

  const failed = renderToStaticMarkup(<ConfigImportExportPanel
    {...base}
    importPreview={null}
    importPreviewState="error"
    importPreviewError="invalid config"
  />);
  expect(failed).toContain("导入预览失败：invalid config");
  expect(failed).toContain("重试");
});
