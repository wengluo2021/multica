import { build } from "esbuild";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import console from "node:console";

const root = fileURLToPath(new URL("../", import.meta.url));
await build({
  absWorkingDir: root,
  entryPoints: ["ui/src/main.ts"],
  outfile: "ui/main.js",
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
});
await build({
  absWorkingDir: root,
  entryPoints: ["server/src/index.ts"],
  outfile: "dist/server/index.mjs",
  bundle: true,
  format: "esm",
  platform: "node",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  target: "node22",
});
const artifact = new URL("../dist/plugin/", import.meta.url);
await mkdir(new URL("../dist/scripts/", import.meta.url), { recursive: true });
await copyFile(new URL("embedding-worker.py", import.meta.url), new URL("../dist/scripts/embedding-worker.py", import.meta.url));
const runbooks = new URL("../runbooks/", import.meta.url);
const serverRunbooks = new URL("../dist/runbooks/", import.meta.url);
await rm(serverRunbooks, { recursive: true, force: true });
await mkdir(serverRunbooks, { recursive: true });
for (const entry of await readdir(runbooks, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith(".md")) {
    await copyFile(new URL(entry.name, runbooks), new URL(entry.name, serverRunbooks));
  }
}
await mkdir(new URL("ui/", artifact), { recursive: true });
await copyFile(new URL("../multica.plugin.json", import.meta.url), new URL("multica.plugin.json", artifact));
await copyFile(new URL("../ui/main.js", import.meta.url), new URL("ui/main.js", artifact));
console.log("Built panel, server and plugin artifact.");
