import { useEffect } from "react";
import type { PageMode } from "../app-types.js";

/**
 * Keeps the tab title in step with the visible page. `dirty` marks unsaved
 * config drafts so they stay visible even when the user is on another page.
 */
export function useDocumentTitle(pageMode: PageMode, dirty = false) {
  useEffect(() => {
    const pageTitle: Record<PageMode, string> = {
      dashboard: "总览",
      analytics: "仪表盘",
      usage: "用量",
      routes: "路由",
      config: "配置",
      logs: "日志",
      samples: "样本概览",
      health: "健康"
    };

    document.title = `${dirty ? "● 未保存 · " : ""}${pageTitle[pageMode]} · CompactGate`;
  }, [pageMode, dirty]);
}
