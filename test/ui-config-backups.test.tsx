// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ConfigBackupsPanel } from "../src/ui/config/ConfigBackupsPanel.js";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

function mountPanel(restoreBackup = vi.fn(async () => undefined), deleteBackup = vi.fn(async () => undefined)) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  return {
    container,
    restoreBackup,
    deleteBackup,
    render: (hasPendingChanges = true) => act(async () => root.render(
      <ConfigBackupsPanel restoreBackup={restoreBackup} deleteBackup={deleteBackup} hasPendingChanges={hasPendingChanges} />
    )),
    close: () => act(async () => root.unmount())
  };
}

const backups = [
  { id: "compactgate.json.backup.1798461412133.newest.json", created_at: "2026-12-29T12:00:00.000Z", size_bytes: 2048 },
  { id: "compactgate.json.backup.1798461412000.older.json", created_at: "2026-12-29T11:00:00.000Z", size_bytes: 512 }
];

it("lists backups, confirms restore with draft warning and refreshes the list", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ backups }))
    .mockResolvedValueOnce(Response.json({ backups: [backups[0]] }));
  vi.stubGlobal("fetch", fetchMock);
  const view = mountPanel();
  try {
    await view.render(true);
    await flush();
    expect(view.container.querySelectorAll(".config-backup-item")).toHaveLength(2);
    expect(view.container.textContent).toContain("最新备份");
    expect(view.container.textContent).toContain("备份 #2");
    expect(view.container.textContent).toContain("2.0 KiB");

    const restoreButton = view.container.querySelector<HTMLButtonElement>(".config-backup-restore")!;
    await act(async () => restoreButton.click());
    expect(view.container.querySelector(".config-backup-confirm")?.textContent).toContain("并丢弃未保存草稿");

    const confirm = [...view.container.querySelectorAll<HTMLButtonElement>(".config-backup-confirm button")]
      .find((button) => button.textContent === "确认恢复")!;
    await act(async () => confirm.click());
    await flush();
    expect(view.restoreBackup).toHaveBeenCalledWith(backups[0].id);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).toContain("已从备份恢复配置");
    expect(view.container.querySelectorAll(".config-backup-item")).toHaveLength(1);
  } finally {
    await view.close();
  }
});

it("creates a manual backup and refreshes the rotated list", async () => {
  const created = { id: "compactgate.json.backup.1798461413000.created.json", created_at: "2026-12-29T13:00:00.000Z", size_bytes: 4096 };
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ backups }))
    .mockResolvedValueOnce(Response.json({ backup: created }))
    .mockResolvedValueOnce(Response.json({ backups: [created, backups[0], backups[1]] }));
  vi.stubGlobal("fetch", fetchMock);
  const view = mountPanel();
  try {
    await view.render(false);
    await flush();
    const createButton = view.container.querySelector<HTMLButtonElement>(".config-backup-create")!;
    expect(createButton.textContent).toBe("立即备份");
    await act(async () => createButton.click());
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1][0]).toBe("/api/config/backups");
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: "POST" });
    expect(view.container.textContent).toContain("已创建备份");
    expect(view.container.querySelectorAll(".config-backup-item")).toHaveLength(3);
    expect(view.container.querySelector(".config-backup-item strong")?.textContent).toBe("最新备份");
  } finally {
    await view.close();
  }
});

it("downloads a backup JSON and reports the credential warning", async () => {
  const payload = { logging: { keep_recent: 11 }, primary: { model_override: "backup-model" } };
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ backups }))
    .mockResolvedValueOnce(Response.json(payload));
  vi.stubGlobal("fetch", fetchMock);
  const createObjectURL = vi.fn((_blob: Blob) => "blob:backup");
  const revokeObjectURL = vi.fn((_url: string) => undefined);
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }));
  let downloadedName = "";
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloadedName = this.download;
  });
  const view = mountPanel();
  try {
    await view.render(false);
    await flush();
    const button = view.container.querySelector<HTMLButtonElement>(".config-backup-download")!;
    expect(button.textContent).toBe("下载");
    await act(async () => button.click());
    await flush();
    expect(fetchMock).toHaveBeenLastCalledWith(
      `/api/config/backups/download?backup_id=${encodeURIComponent(backups[0].id)}`,
      expect.anything()
    );
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(createObjectURL.mock.calls[0][0]).toBeInstanceOf(Blob);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:backup");
    expect(downloadedName).toBe("compactgate-config-backup-2026-12-29T12-00-00-000Z.json");
    expect(view.container.textContent).toContain("已下载备份");
    expect(view.container.textContent).toContain("请按凭据文件保管");
  } finally {
    await view.close();
  }
});

it("compares a backup with the saved config inline and toggles the diff panel", async () => {
  const diff = {
    backup_id: backups[0].id,
    changes: [
      { path: "primary.model_override", label: "Codex 主路由 · 主模型覆盖", current: "saved-model", backup: "未设置" },
      { path: "logging.keep_recent", label: "日志 · 每页条数", current: "200", backup: "100" }
    ],
    truncated: false
  };
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ backups }))
    .mockResolvedValueOnce(Response.json(diff));
  vi.stubGlobal("fetch", fetchMock);
  const view = mountPanel();
  try {
    await view.render(false);
    await flush();
    const toggle = view.container.querySelector<HTMLButtonElement>(".config-backup-diff-toggle")!;
    expect(toggle.textContent).toBe("对比当前配置");
    await act(async () => toggle.click());
    await flush();
    expect(fetchMock).toHaveBeenLastCalledWith(
      `/api/config/backups/diff?backup_id=${encodeURIComponent(backups[0].id)}`,
      expect.anything()
    );
    const panel = view.container.querySelector(".config-backup-diff")!;
    expect(panel.textContent).toContain("与当前已保存配置的差异");
    expect(panel.textContent).toContain("2 项");
    expect(panel.textContent).toContain("Codex 主路由 · 主模型覆盖");
    expect(panel.textContent).toContain("saved-model");
    expect(panel.textContent).toContain("未设置");
    expect(panel.textContent).toContain("日志 · 每页条数");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("收起对比");

    await act(async () => toggle.click());
    expect(view.container.querySelector(".config-backup-diff")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally {
    await view.close();
  }
});

it("shows an empty diff, reports compare failures and retries", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ backups }))
    .mockResolvedValueOnce(Response.json({ error: "diff failed" }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ backup_id: backups[0].id, changes: [], truncated: false }));
  vi.stubGlobal("fetch", fetchMock);
  const view = mountPanel();
  try {
    await view.render(false);
    await flush();
    const toggle = view.container.querySelector<HTMLButtonElement>(".config-backup-diff-toggle")!;
    await act(async () => toggle.click());
    await flush();
    expect(view.container.querySelector(".config-backup-diff .error-banner")?.textContent).toContain("备份对比失败：diff failed");
    const retry = [...view.container.querySelectorAll<HTMLButtonElement>(".config-backup-diff button")]
      .find((button) => button.textContent === "重试")!;
    await act(async () => retry.click());
    await flush();
    expect(view.container.querySelector(".config-backup-diff-empty")?.textContent).toContain("与当前已保存配置一致");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  } finally {
    await view.close();
  }
});

it("confirms deletion and reports list read failures with retry", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "backup listing failed" }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ backups }))
    .mockResolvedValueOnce(Response.json({ backups: [backups[1]] }));
  vi.stubGlobal("fetch", fetchMock);
  const view = mountPanel(vi.fn(async () => undefined), vi.fn(async () => undefined));
  try {
    await view.render(false);
    await flush();
    expect(view.container.querySelector(".error-banner")?.textContent).toContain("备份列表读取失败");
    const retry = [...view.container.querySelectorAll<HTMLButtonElement>(".error-banner button")]
      .find((button) => button.textContent === "重试")!;
    await act(async () => retry.click());
    await flush();
    expect(view.container.querySelectorAll(".config-backup-item")).toHaveLength(2);

    const deleteButton = view.container.querySelector<HTMLButtonElement>(".config-backup-delete")!;
    await act(async () => deleteButton.click());
    expect(view.container.querySelector(".config-backup-confirm")?.textContent).toContain("确定删除这份备份");
    const confirm = [...view.container.querySelectorAll<HTMLButtonElement>(".config-backup-confirm button")]
      .find((button) => button.textContent === "确认删除")!;
    await act(async () => confirm.click());
    await flush();
    expect(view.deleteBackup).toHaveBeenCalledWith(backups[0].id);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(view.container.textContent).toContain("已删除备份");
  } finally {
    await view.close();
  }
});
