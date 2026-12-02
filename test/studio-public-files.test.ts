import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "vite";
import { expect, it } from "vitest";
import { studioPublish } from "../src/build/studio-publish.js";
import { startAppInDir } from "./helpers/server-test-lifecycle.js";

it("publishes mutable public files, retires only owned paths, and caches only generated assets", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "studio-public-")));
  const out = path.join(root, "dist/public");
  const dir = path.join(root, "public");
  const original = process.cwd();
  try {
    await mkdir(path.join(dir, "assets"), { recursive: true });
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, "unowned.txt"), "keep");
    await writeFile(path.join(root, "index.html"), '<script type="module" src="/main.js"></script>');
    await writeFile(path.join(dir, "retire.txt"), "published");
    const logo = "assets/logo-AbCd1234.svg"; // A hash-looking public filename is still mutable.
    const publish = async (v: number) => {
      await writeFile(path.join(root, "main.js"), "console.log(" + v + ")");
      await build({ root, configFile: false, logLevel: "silent", plugins: [studioPublish()], build: { outDir: out } });
    };
    await writeFile(path.join(dir, logo), "A");
    await publish(1);
    const first = (await readdir(path.join(out, "assets"))).find(f => f.endsWith(".js"))!;
    await writeFile(path.join(dir, logo), "B");
    await unlink(path.join(dir, "retire.txt"));
    await publish(2);
    process.chdir(root);
    const app = await startAppInDir(root);
    try {
      for (const method of ["HEAD", "GET"]) {
        const publicFile = await fetch(app.url + "/" + logo, { method });
        expect(publicFile.headers.get("cache-control")).toBe("no-cache");
        expect(await publicFile.text()).toBe(method === "GET" ? "B" : "");
        const generated = await fetch(app.url + "/assets/" + first, { method });
        expect(generated.status).toBe(200);
        expect(generated.headers.get("cache-control")).toContain("immutable");
        await generated.arrayBuffer();
      }
      await publish(3);
      expect((await fetch(app.url + "/retire.txt")).status).toBe(404);
      expect(await readFile(path.join(out, "unowned.txt"), "utf8")).toBe("keep");
    } finally { await app.close(); }
  } finally {
    process.chdir(original);
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["unchanged", "added", "removed"])("adopts a legacy ledger without ageing a tab when public assets are %s", async change => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "studio-public-ledger-")));
  const out = path.join(root, "dist/public");
  const buildApp = () => build({ root, configFile: false, logLevel: "silent", plugins: [studioPublish()], build: { outDir: out } });
  try {
    await mkdir(path.join(root, "public/assets"), { recursive: true });
    const publicAsset = path.join(root, "public/assets/notice.svg");
    if (change === "removed") await writeFile(publicAsset, "<svg/>");
    await writeFile(path.join(root, "public/favicon.svg"), "<svg/>");
    await writeFile(path.join(root, "index.html"), '<script type="module" src="/main.js"></script>');
    await writeFile(path.join(root, "main.js"), 'import("./lazy.js").then(m => console.log(m.default))');
    for (const v of [1, 2]) { await writeFile(path.join(root, "lazy.js"), "export default " + v); await buildApp(); }
    const db = new DatabaseSync(out + ".releases.sqlite");
    let old: string;
    try {
      const row = db.prepare("SELECT assets, previous FROM release WHERE slot=1").get()!;
      const hashed = (column: unknown): string[] => (JSON.parse(String(column)) as string[]).filter(f => f.startsWith("assets/"));
      old = hashed(row.previous).find(file => file.startsWith("assets/lazy-"))!;
      db.exec("DROP TABLE immutable_asset");
      db.prepare("UPDATE release SET assets=?, previous=? WHERE slot=1").run(JSON.stringify(hashed(row.assets)), JSON.stringify([old]));
    } finally { db.close(); }
    const firstBytes = await readFile(path.join(out, old));
    if (change === "added") await writeFile(publicAsset, "<svg/>");
    if (change === "removed") await unlink(publicAsset);
    await buildApp();
    expect(await readFile(path.join(out, old))).toEqual(firstBytes);
    await writeFile(path.join(root, "public/notice.txt"), "notice");
    await buildApp();
    expect(await readFile(path.join(out, old))).toEqual(firstBytes);
    await unlink(path.join(root, "public/notice.txt"));
    await buildApp();
    await expect(readFile(path.join(out, "notice.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(out, old))).toEqual(firstBytes);
    await writeFile(path.join(root, "lazy.js"), "export default 3");
    await buildApp();
    await expect(readFile(path.join(out, old))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
