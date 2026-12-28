import type { ClaudeScene } from "./types.js";

/** Ordered Claude scene identifiers shared by routing validation and health presentation. */
export const CLAUDE_SCENES: readonly ClaudeScene[] = [
  "default",
  "long_context",
  "background",
  "web_search",
  "thinking",
  "image"
];

export function isClaudeScene(value: unknown): value is ClaudeScene {
  return typeof value === "string" && (CLAUDE_SCENES as readonly string[]).includes(value);
}

export const CLAUDE_SCENE_LABELS: Record<ClaudeScene, string> = {
  default: "默认对话",
  long_context: "长上下文",
  background: "后台任务",
  web_search: "网页搜索",
  thinking: "思考",
  image: "图片输入"
};
