import { expect, it } from "vitest";
import { setEnv, startApp, startUpstream, writeJsonResponse } from "./helpers/server-test-utils.js";

it.each([
  ["codex", "codex", "env"],
  ["claude", "claude", "env"],
  ["codex", "claude", "env"],
  ["claude", "codex", "env"],
  ["codex", "claude", "direct"],
  ["claude", "codex", "direct"],
  ["codex", "claude", "missing"],
  ["claude", "codex", "missing"]
] as const)("copying %s to %s retains the %s credential source", async (source, target, kind) => {
  setEnv("PROFILE_COPY_SOURCE_KEY", "synthetic-source-env");
  setEnv("ANTHROPIC_AUTH_TOKEN", "synthetic-unrelated-env");
  const received: unknown[] = [];
  const upstream = await startUpstream((req, res) => {
    received.push(req.headers.authorization ?? req.headers["x-api-key"] ?? null);
    writeJsonResponse(res, { object: "list", data: [] });
  });
  const app = await startApp();
  const route = {
    base_url: upstream.url,
    api_key: kind === "direct" ? "synthetic-direct" : "",
    api_key_env: kind === "env" ? "PROFILE_COPY_SOURCE_KEY" : ""
  };
  const routes = { primary: route, compact: { ...route, upstream_mode: "split" } };
  await app.config.saveProfile(source, "Source", source === "codex" ? routes : { claude: routes });
  const sourceId = app.config.get().profile_scopes![source]!.profiles![0].id;
  await app.config.duplicateProfile(source, sourceId, "Copied", target);
  const copiedId = app.config.get().profile_scopes![target]!.profiles!.find(profile => profile.name === "Copied")!.id;
  await app.config.applyProfile(target, copiedId);
  const applied = target === "codex" ? app.config.get() : app.config.get().claude;
  expect(applied.primary.api_key_env).toBe(route.api_key_env);
  expect(applied.compact.api_key_env).toBe(route.api_key_env);
  const response = await fetch(`${app.url}${target === "codex" ? "/v1/models" : "/anthropic/v1/models"}`);
  expect(response.status).toBe(200);
  await response.text();
  expect(received).toEqual([kind === "env" ? "Bearer synthetic-source-env" : kind === "direct" ? "Bearer synthetic-direct" : null]);
});
