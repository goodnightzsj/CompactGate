import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "vite";
import { expect, it, vi } from "vitest";
import { studioPublish } from "../src/build/studio-publish.js";

const fault = vi.hoisted(() => ({ unlink: "", rename: "" }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync(src: string, dst: string) {
    if (dst === fault.rename) { fault.rename = ""; throw new Error("fixture cannot switch entry"); }
    fs.renameSync(src, dst);
  }, unlinkSync(file: string) {
    if (file === fault.unlink) throw new Error("fixture cannot unlink expired asset");
    fs.unlinkSync(file);
  } };
});

async function setup() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "compactgate-release-boundary-")));
  const outDir = path.join(root, "public"), ledger = outDir + ".releases.sqlite";
  const warnings: string[] = [];
  const publish = async (v: number) => {
    await writeFile(path.join(root, "index.html"), `<title>v${v}</title><script type="module" src="/app.js"></script>`);
    await writeFile(path.join(root, "app.js"), `console.log(${v})`);
    await build({ root, publicDir: path.join(root, "inputs"), configFile: false, plugins: [studioPublish()], logLevel: "silent", build: { outDir,
      rollupOptions: { onwarn: warning => warnings.push(warning.message) } } });
  };
  const html = () => readFile(path.join(outDir, "index.html"), "utf8");
  const assets = () => readdir(path.join(outDir, "assets")).then(files => files.sort());
  const matches = async (db: DatabaseSync) => db.prepare("SELECT entry FROM release").get()?.entry === createHash("sha256").update(await html()).digest("hex");
  return { root, outDir, ledger, publish, html, assets, matches, warnings, remove: () => rm(root, { recursive: true, force: true }) };
}

it.each(["missing", "mismatched"])("preserves unowned assets when the release inventory is %s", async inventory => {
  const app = await setup();
  try {
    if (inventory === "mismatched") await app.publish(0);
    await mkdir(path.join(app.outDir, "assets"), { recursive: true });
    await writeFile(path.join(app.outDir, "index.html"), '<script src="/assets/legacy.js"></script>');
    await writeFile(path.join(app.outDir, "assets/legacy.js"), "legacy build");
    const unrelated = path.join(app.outDir, "assets/operator-upload.svg");
    await writeFile(unrelated, "<svg>operator owned</svg>");
    await app.publish(1); await app.publish(2); await app.publish(3);
    expect(await readFile(unrelated, "utf8")).toBe("<svg>operator owned</svg>");
    expect(await readFile(path.join(app.outDir, "assets/legacy.js"), "utf8")).toBe("legacy build");
  } finally { await app.remove(); }
});

it.each([false, true])("publishes owned file/directory transitions and rolls back a late failure (was directory: %s)", async wasDir => {
  const app = await setup();
  const inputs = path.join(app.root, "inputs"), help = path.join(inputs, "help");
  const writeHelp = async (dir: boolean, text: string) => {
    if (dir) await mkdir(help);
    await writeFile(dir ? path.join(help, "index.txt") : help, text);
  };
  try {
    await mkdir(inputs); await writeHelp(wasDir, "old"); await writeFile(path.join(inputs, "badge.txt"), "old");
    await app.publish(1);
    const oldAssets = await app.assets();
    await rename(help, path.join(app.root, "retired")); await writeHelp(!wasDir, "new");
    await writeFile(path.join(inputs, "badge.txt"), "new");
    fault.rename = path.join(app.outDir, "index.html");
    await expect(app.publish(2)).rejects.toThrow("fixture cannot switch entry");
    expect(await readFile(path.join(app.outDir, wasDir ? "help/index.txt" : "help"), "utf8")).toBe("old");
    expect(await readFile(path.join(app.outDir, "badge.txt"), "utf8")).toBe("old");
    expect(await app.html()).toContain("v1");
    expect(await app.assets()).toEqual(oldAssets);
    const db = new DatabaseSync(app.ledger, { readOnly: true });
    try { expect(await app.matches(db)).toBe(true); } finally { db.close(); }
    if (wasDir) {
      const unknown = path.join(app.outDir, "help/keep.txt");
      await writeFile(unknown, "keep");
      await expect(app.publish(2)).rejects.toThrow(/unowned/i);
      expect(await readFile(unknown, "utf8")).toBe("keep");
      expect(await readFile(path.join(app.outDir, "badge.txt"), "utf8")).toBe("old");
      await rename(unknown, path.join(app.root, "keep.txt"));
    }
    await app.publish(2);
    expect(await app.html()).toContain("v2");
    expect(await readFile(path.join(app.outDir, wasDir ? "help" : "help/index.txt"), "utf8")).toBe("new");
    expect(await readFile(path.join(app.outDir, "badge.txt"), "utf8")).toBe("new");
  } finally { fault.rename = ""; await app.remove(); }
});

it.each(["operator note", "release note"])("does not claim a preexisting file even when its bytes match (%s)", async before => {
  const app = await setup(), target = path.join(app.outDir, "notice.txt"), inputs = path.join(app.root, "inputs");
  try {
    await app.publish(1);
    await writeFile(target, before);
    await mkdir(inputs);
    await writeFile(path.join(inputs, "notice.txt"), "release note");
    await expect(app.publish(2)).rejects.toThrow(/unowned.*notice\.txt/i);
    expect(await app.html()).toContain("v1");
    expect(await readFile(target, "utf8")).toBe(before);
    await rename(inputs, path.join(app.root, "withdrawn"));
    await app.publish(3); await app.publish(4);
    expect(await readFile(target, "utf8")).toBe(before);
  } finally { await app.remove(); }
});

it.each([false, true])("publishes case-only public renames through rollback and retirement (nested=%s)", async nested => {
  const app = await setup(), inputs = path.join(app.root, "inputs");
  const oldName = nested ? "Help/Guide.txt" : "Guide.txt", newName = nested ? "help/guide.txt" : "guide.txt";
  try {
    await mkdir(path.dirname(path.join(inputs, oldName)), { recursive: true });
    await writeFile(path.join(inputs, oldName), "old");
    await app.publish(1);
    const priorAssets = await app.assets();
    if (nested) await rename(path.join(inputs, "Help"), path.join(inputs, "help"));
    await rename(path.join(inputs, nested ? "help/Guide.txt" : oldName), path.join(inputs, newName));
    await writeFile(path.join(inputs, newName), "new");
    fault.rename = path.join(app.outDir, "index.html");
    await expect(app.publish(2)).rejects.toThrow("fixture cannot switch entry");
    expect(await app.html()).toContain("v1");
    expect(await readFile(path.join(app.outDir, oldName), "utf8")).toBe("old");
    expect(await app.assets()).toEqual(priorAssets);
    for (const v of [2, 3, 4]) {
      await app.publish(v);
      expect(await readFile(path.join(app.outDir, newName), "utf8")).toBe("new");
    }
    await rename(inputs, path.join(app.root, "retired-inputs"));
    await app.publish(5); await app.publish(6);
    await expect(readFile(path.join(app.outDir, newName))).rejects.toMatchObject({ code: "ENOENT" });
    if (nested) await expect(readdir(path.join(app.outDir, "help"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { fault.rename = ""; await app.remove(); }
});

it.each(["hard link", "symlink", "directory symlink"])("does not mistake an unowned %s for a case alias of an owned file", async kind => {
  const app = await setup(), inputs = path.join(app.root, "inputs");
  try {
    await mkdir(inputs);
    await writeFile(path.join(inputs, "Guide.txt"), "old");
    await app.publish(1);
    if (kind === "directory symlink") {
      await symlink(app.outDir, path.join(app.outDir, "operator.txt"), "dir");
      await mkdir(path.join(inputs, "operator.txt"));
      await writeFile(path.join(inputs, "operator.txt/Guide.txt"), "new");
    } else {
      await (kind === "hard link" ? link : symlink)(path.join(app.outDir, "Guide.txt"), path.join(app.outDir, "operator.txt"));
      await writeFile(path.join(inputs, "operator.txt"), "new");
    }
    await expect(app.publish(2)).rejects.toThrow(/unowned.*operator\.txt/i);
    expect(await readFile(path.join(app.outDir, kind === "directory symlink" ? "operator.txt/Guide.txt" : "operator.txt"), "utf8")).toBe("old");
    expect(await app.html()).toContain("v1");
  } finally { await app.remove(); }
});

it.each([false, true])("retires only publisher-created empty directories across four releases (preexisting=%s)", async preexisting => {
  const app = await setup(), input = path.join(app.root, "inputs/help"), live = path.join(app.outDir, "help");
  try {
    if (preexisting) await mkdir(live, { recursive: true });
    await mkdir(path.join(input, "nested"), { recursive: true });
    await writeFile(path.join(input, "nested/page"), "old");
    await app.publish(1);
    await rename(input, path.join(app.root, "retired"));
    await app.publish(2); await app.publish(3);
    await writeFile(input, "new");
    if (preexisting) {
      await expect(app.publish(4)).rejects.toThrow(/unowned/i);
      expect(await readdir(live)).toEqual([]);
      expect(await app.html()).toContain("v3");
    } else {
      await app.publish(4);
      expect(await readFile(live, "utf8")).toBe("new");
    }
  } finally { await app.remove(); }
});

it.each(["delete", "wal"])("does not expose a failed publication to tabs with an open %s ledger reader", async mode => {
  const app = await setup();
  try {
    await app.publish(1); await app.publish(2);
    const prior = await app.assets();
    const db = new DatabaseSync(app.ledger);
    try {
      expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("delete");
      if (mode === "wal") expect(db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode).toBe("wal");
      db.exec("BEGIN"); db.prepare("SELECT * FROM release").get();
      if (mode === "delete") await expect(app.publish(3)).rejects.toThrow(/locked/i);
      else await app.publish(3);
      db.exec("ROLLBACK");
      expect(await app.matches(db)).toBe(true);
      expect(await app.html()).toContain(mode === "delete" ? "v2" : "v3");
      if (mode === "delete") { expect(await app.assets()).toEqual(prior); await app.publish(3); }
      expect(await app.matches(db)).toBe(true);
      expect(await app.html()).toContain("v3");
    } finally { db.close(); }
  } finally { await app.remove(); }
}, 25_000);

it("reports retirement failure as a warning and retries owned leftovers on the next release", async () => {
  const app = await setup();
  try {
    await app.publish(1); const [old] = await app.assets(); await app.publish(2);
    fault.unlink = path.join(app.outDir, "assets", old);
    await app.publish(3);
    const db = new DatabaseSync(app.ledger, { readOnly: true });
    try { expect(await app.matches(db)).toBe(true); } finally { db.close(); }
    expect(await app.html()).toContain("v3");
    expect(app.warnings.join(" ")).toContain("fixture cannot unlink expired asset");
    expect(await app.assets()).toContain(old);
    fault.unlink = "";
    await app.publish(4);
    expect(await app.assets()).not.toContain(old);
  } finally { fault.unlink = ""; await app.remove(); }
});
