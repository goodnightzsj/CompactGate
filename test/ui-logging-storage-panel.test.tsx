import type { Dispatch, SetStateAction } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { emptyForm } from "../src/ui/config/config-form-state.js";
import { LoggingStoragePanel } from "../src/ui/config/LoggingStoragePanel.js";
import type { ConfigFormState } from "../src/ui/config/types.js";
import type { HealthResponse } from "../src/shared/types.js";
import { useLogBodyMaintenance } from "../src/ui/hooks/useLogBodyMaintenance.js";

function Panel(props: Omit<Parameters<typeof LoggingStoragePanel>[0], "maintenance">) {
  return <LoggingStoragePanel {...props} maintenance={useLogBodyMaintenance()} />;
}

describe("LoggingStoragePanel", () => {
  it("explains inactive capture limits without discarding their draft values", () => {
    const markup = renderToStaticMarkup(<Panel
      form={{ ...emptyForm(), loggingCaptureDir: "", loggingPersistBody: false, loggingCaptureBodyMaxMiB: 12 }}
      onFormChange={() => undefined} />);
    expect(markup).toContain("当前草稿未启用抓包");
    expect(markup).toContain("环境变量可覆盖");
    expect(markup).toContain('aria-describedby="logging-capture-scope"');
    expect(markup).toContain('value="12"');
  });
  it("renders labeled storage controls and an explicit maintenance action", () => {
    const setForm: Dispatch<SetStateAction<ConfigFormState>> = () => undefined;
    const markup = renderToStaticMarkup(
      <Panel form={emptyForm()} onFormChange={setForm} />
    );

    expect(markup).toContain('role="radiogroup"');
    expect(markup.match(/role="radio"/g)).toHaveLength(3);
    expect(markup).toContain('for="logging-keep-recent"');
    expect(markup).toContain('for="logging-capture-dir"');
    expect(markup).toContain("清理历史正文");
    expect(markup).not.toContain("正文脱敏");
    const directoryInput = markup.match(/<input[^>]*id="logging-capture-dir"[^>]*>/)?.[0];
    expect(directoryInput).toBeDefined();
    expect(directoryInput).not.toContain("disabled");
  });

  it("reports reclaimed space after a confirmed body purge", () => {
    const maintenance = {
      outcome: {
        state: "success",
        result: { rows_cleared: 3, row_count_before: 10, row_count_after: 10, database_bytes_before: 2048, database_bytes_after: 1024 }
      },
      purgeStoredBodies: async () => undefined,
      dismiss: () => undefined
    } as unknown as ReturnType<typeof useLogBodyMaintenance>;
    const markup = renderToStaticMarkup(
      <LoggingStoragePanel form={emptyForm()} onFormChange={() => undefined} maintenance={maintenance} />
    );
    expect(markup).toContain("已清理 3 条正文记录");
    expect(markup).toContain("回收 1.00 KiB");
  });

  it("shows current SQLite and capture usage against their configured caps", () => {
    const health = {
      logger: {
        database_path: "/synthetic/compactgate-logs.sqlite",
        database_bytes: 512 * 1024 * 1024,
        database_max_bytes: 1024 * 1024 * 1024,
        persist_error_count: 0,
        last_persist_error: null,
        last_persist_error_at: null
      },
      capture: {
        directory: "/synthetic/captures",
        bytes: 1024 * 1024 * 1024,
        max_bytes: 20 * 1024 * 1024 * 1024
      }
    } as unknown as HealthResponse;
    const markup = renderToStaticMarkup(
      <Panel form={emptyForm()} onFormChange={() => undefined} health={health} />
    );
    expect(markup).toContain("当前占用");
    expect(markup).toContain("SQLite 占用");
    expect(markup).toContain("512 MiB / 1.00 GiB · 50%");
    expect(markup).toContain("抓包占用");
    expect(markup).toContain("1.00 GiB / 20.0 GiB · 5%");
    expect(markup).toContain('aria-label="SQLite 占用"');

    const disabled = renderToStaticMarkup(
      <Panel form={emptyForm()} onFormChange={() => undefined} health={{ ...health, capture: { directory: null, bytes: null, max_bytes: 0 } }} />
    );
    expect(disabled).toContain("抓包占用");
    expect(disabled).toContain("未启用");
  });
});
