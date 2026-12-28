import type { ClaudeScene, ClaudeSceneMap, ClaudeSceneTarget } from "../../shared/types.js";
import { CLAUDE_SCENES } from "../../shared/claude-scheduling.js";

export const CLAUDE_SCENE_HINTS: Record<ClaudeScene, string> = {
  default: "未命中其他场景的普通请求。",
  long_context: "请求文本字节达到长上下文阈值时触发。",
  background: "请求模型包含 haiku 时触发（如后台任务）。",
  web_search: "请求 tools 中包含 web_search 类型时触发。",
  thinking: "请求启用 thinking（未显式 disabled）时触发。",
  image: "请求 messages 包含图片输入时触发。"
};

export function emptyClaudeSceneMap(): ClaudeSceneMap {
  return Object.fromEntries(CLAUDE_SCENES.map((scene) => [scene, {
    profile_id: "",
    model: ""
  }])) as ClaudeSceneMap;
}

export function normalizeClaudeSceneMap(
  value: Partial<ClaudeSceneMap> | null | undefined
): ClaudeSceneMap {
  const sceneMap = emptyClaudeSceneMap();
  if (!value || typeof value !== "object") {
    return sceneMap;
  }
  for (const scene of CLAUDE_SCENES) {
    const target = value[scene] as Partial<ClaudeSceneTarget> | undefined;
    sceneMap[scene] = {
      profile_id: typeof target?.profile_id === "string" ? target.profile_id : "",
      model: typeof target?.model === "string" ? target.model : ""
    };
  }
  return sceneMap;
}
