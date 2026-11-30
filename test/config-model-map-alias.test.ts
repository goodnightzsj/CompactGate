import path from "node:path";
import { expect, it } from "vitest";
import { ConfigStore } from "../src/server/config.js";
import { resolveClaudeMappedModel } from "../src/server/claude-models.js";
import { makeConfigDir } from "./helpers/config-test-utils.js";

it("merges the Claude default alias with unrelated role overrides, but gives an explicit default precedence", async () => {
  const store = await ConfigStore.load(path.join(await makeConfigDir(), "fixture.json"));
  try {
    await store.patch({ claude: { model_map: { default: "old", haiku: "keep-haiku" } } });
    for (const [slots, expected] of [
      [{ opus: "new-opus" }, "from-alias"],
      [{ default: "explicit", opus: "new-opus" }, "explicit"],
      [{ default: "", opus: "new-opus" }, ""]
    ] as const) {
      const saved = await store.patch({ claude: { primary: { model_override: "from-alias" }, model_map: slots } });
      expect(saved.claude.primary.model_override).toBe(expected);
      expect(resolveClaudeMappedModel("other", saved)).toBe(expected || null);
      expect(resolveClaudeMappedModel("claude-opus-4", saved)).toBe("new-opus");
      expect(resolveClaudeMappedModel("claude-haiku-4", saved)).toBe("keep-haiku");
    }
  } finally { store.oauth.close(); }
});
