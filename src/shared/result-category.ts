import type { RequestResultCategory } from "./types.js";

/** User-facing labels for the unified semantic result category vocabulary. */
export const REQUEST_RESULT_CATEGORY_LABELS: Record<RequestResultCategory, string> = {
  success: "成功",
  client_cancel: "客户端取消",
  auth: "鉴权失败",
  quota: "额度不足",
  rate_limit: "限流",
  model_incompatible: "模型不兼容",
  request_shape: "请求形状",
  transient: "传输/流失败"
};

export const REQUEST_RESULT_CATEGORIES = Object.keys(REQUEST_RESULT_CATEGORY_LABELS) as RequestResultCategory[];

export function isRequestResultCategory(value: unknown): value is RequestResultCategory {
  return typeof value === "string" && (REQUEST_RESULT_CATEGORIES as string[]).includes(value);
}

/** Label for a stored category; null/unknown rows read as unrecorded. */
export function requestResultCategoryLabel(category: RequestResultCategory | null | undefined): string {
  return category == null ? "未记录类别" : REQUEST_RESULT_CATEGORY_LABELS[category] ?? "未记录类别";
}
