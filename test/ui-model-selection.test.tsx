import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConfigModelPanel } from "../src/ui/config/ConfigModelPanel.js";
import { emptyForm } from "../src/ui/config/config-form-state.js";

vi.mock("../src/ui/config/useUpstreamModels.js", () => ({
  useUpstreamModels: () => ({
    models: ["model-a"], fetchState: "loaded", fetchMeta: null,
    fetchModels: async () => undefined
  })
}));

describe("model override selection agrees with the input", () => {
  it.each([
    { model: "model-a", selected: "model-a" },
    { model: " model-a ", selected: "model-a" },
    { model: " custom-model ", selected: "custom-model" },
    { model: "   ", selected: "跟随请求" }
  ])("keeps the selected override visible for $model without rewriting its draft", ({ model, selected }) => {
    const markup = renderToStaticMarkup(<ConfigModelPanel config={null}
      form={{ ...emptyForm(), primaryModelOverride: model }} linkedCompactModel="compact"
      onFormChange={() => undefined} onUnlockCompactModel={() => undefined}
      onRestoreLinkedMode={() => undefined} />);
    const selectedLabel = markup.match(/aria-label="上游模型：([^"]+)"/)?.[1];
    expect(selectedLabel).toBe(selected);
    expect(markup.match(/<input id="primary-model-override"[^>]*>/)?.[0]).toContain(`value="${model}"`);
  });
});
