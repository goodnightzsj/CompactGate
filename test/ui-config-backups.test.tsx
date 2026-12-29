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
