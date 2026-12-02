import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { build, createBuilder } from "vite";
import { describe, expect, it } from "vitest";

const configFile = path.resolve(import.meta.dirname, "../vite.config.ts");
describe("Studio release publication", () => {
  it("preserves unowned legacy assets and retains one different complete build across repeats and failure", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "compactgate-ui-release-")));
    const outDir = path.join(root, "dist/public");
    const assets = path.join(outDir, "assets");
    const opts = { root, configFile, logLevel: "silent" as const, build: { outDir } };
    const publish = () => createBuilder(opts).then(builder => builder.buildApp());
    const input = async (version: number) => {
      await writeFile(path.join(root, "style.css"), `body { padding: ${version}px; }`);
      await writeFile(path.join(root, "lazy.js"), `export default ${version};`);
    };
    try {
      await writeFile(path.join(root, "index.html"), '<script type="module" src="/entry.js"></script>');
      await writeFile(path.join(root, "entry.js"), 'import "./style.css"; import("./lazy.js").then(m => console.log(m.default));');
      await input(1);
      await build({ ...opts, build: { outDir, write: false } });
      await expect(readdir(path.join(root, "dist"))).rejects.toMatchObject({ code: "ENOENT" });
      await mkdir(assets, { recursive: true });
      await writeFile(path.join(assets, "legacy.js"), "old");
      await writeFile(path.join(outDir, "index.html"), '<script src="/assets/legacy.js"></script>');
      await publish();
      const first = (await readdir(assets)).filter(f => f !== "legacy.js");
      expect(first.some(f => f.endsWith(".css")) && first.some(f => f.startsWith("lazy-"))).toBe(true);
      expect(await readFile(path.join(assets, "legacy.js"), "utf8")).toBe("old");
      await publish();
      expect(await readdir(assets)).toContain("legacy.js");
      await input(2);
      await publish();
      const second = (await readdir(assets)).filter(f => f !== "legacy.js" && !first.includes(f));
      expect(await readFile(path.join(assets, "legacy.js"), "utf8")).toBe("old");
      expect(await readdir(assets)).toEqual(expect.arrayContaining(first));
      const activeHtml = await readFile(path.join(outDir, "index.html"), "utf8");
      await input(3);
      const failed = await createBuilder({ ...opts, plugins: [{ name: "synthetic-write-error",
        writeBundle() { throw new Error("synthetic late build failure"); } }] });
      await expect(failed.buildApp()).rejects.toThrow("synthetic late build failure");
      expect(await readFile(path.join(outDir, "index.html"), "utf8")).toBe(activeHtml);
      await expect(build({ ...opts, plugins: [{ name: "synthetic-late-writer", enforce: "post",
        writeBundle: { order: "post", sequential: true, handler() { throw new Error("synthetic last writer"); } } }] }))
        .rejects.toThrow("synthetic last writer");
      expect(await readFile(path.join(outDir, "index.html"), "utf8")).toBe(activeHtml);
      expect((await readdir(assets)).sort()).toEqual([...first, ...second, "legacy.js"].sort());
      await publish();
      const final = await readdir(assets);
      expect(final).toEqual(expect.arrayContaining(second));
      expect(final).toContain("legacy.js");
      for (const f of first) expect(final).not.toContain(f);
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 20_000);

  it("adopts identical legacy HTML without expiring old assets or deleting unowned paths", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "compactgate-ui-legacy-")));
    const outDir = path.join(root, "dist/public"), assets = path.join(outDir, "assets");
    const opts = { root, configFile, logLevel: "silent" as const, build: { outDir } };
    try {
      await mkdir(assets, { recursive: true });
      await writeFile(path.join(root, "index.html"), '<script type="module" src="/entry.js"></script>');
      await writeFile(path.join(root, "entry.js"), "console.log(1)");
      const result = await build({ ...opts, build: { outDir, write: false } });
      if (Array.isArray(result) || !("output" in result)) throw new Error("Expected one browser build.");
      for (const file of result.output) {
        await writeFile(path.join(outDir, file.fileName), file.type === "chunk" ? file.code : file.source);
      }
      const old = path.join(assets, "prior.js");
      await writeFile(old, "pre-existing old tab");
      const unrelated = path.join(root, "unowned");
      await writeFile(unrelated, "untouched");
      await build(opts);
      await build(opts);
      expect(await readFile(old, "utf8")).toBe("pre-existing old tab");
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(outDir + ".releases.sqlite");
      try {
        const row = db.prepare("SELECT previous FROM release").get()!;
        db.prepare("UPDATE release SET previous=?").run(JSON.stringify([...JSON.parse(String(row.previous)), path.relative(outDir, unrelated)]));
      } finally { db.close(); }
      await writeFile(path.join(root, "entry.js"), "console.log(2)");
      await build(opts);
      expect(await readFile(old, "utf8")).toBe("pre-existing old tab");
      expect(await readFile(unrelated, "utf8")).toBe("untouched");
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 20_000);

  it("publishes two concurrent Vite CLI releases without pruning either one's chunks", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "compactgate-ui-concurrent-")));
    const outDir = path.join(root, "dist/public");
    const cli = path.resolve(import.meta.dirname, "../node_modules/vite/bin/vite.js");
    try {
      const versions = await Promise.all([1, 2].map(async version => {
        const dir = path.join(root, String(version));
        await mkdir(dir);
        await writeFile(path.join(dir, "index.html"), `<title>v${version}</title><script type="module" src="/entry.js"></script>`);
        await writeFile(path.join(dir, "entry.js"), 'import "./style.css"; import("./lazy.js").then(m => console.log(m.default));');
        await writeFile(path.join(dir, "style.css"), `body{padding:${version}px}`);
        await writeFile(path.join(dir, "lazy.js"), `export default ${version};`);
        const result = await build({ root: dir, configFile, build: { outDir, write: false }, logLevel: "silent" });
        if (Array.isArray(result) || !("output" in result)) throw new Error("Expected one browser build.");
        return { dir, files: result.output.map(f => f.fileName).filter(f => f.startsWith("assets/")) };
      }));
      await Promise.all(versions.map(({ dir }) => promisify(execFile)(process.execPath,
        [cli, "build", dir, "--config", configFile, "--outDir", outDir, "--logLevel", "silent"],
        { cwd: dir, env: { PATH: process.env.PATH, TMPDIR: root } })));
      expect((await readdir(path.join(outDir, "assets"))).sort()).toEqual(
        [...new Set(versions.flatMap(v => v.files.map(f => path.basename(f))))].sort());
      expect(await readFile(path.join(outDir, "index.html"), "utf8")).toMatch(/<title>v[12]<\/title>/);
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 20_000);
});
