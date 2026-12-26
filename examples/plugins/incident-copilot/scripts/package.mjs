import JSZip from "jszip";
import { readFile, writeFile } from "node:fs/promises";
import { URL } from "node:url";
import console from "node:console";

const artifact = new URL("../dist/plugin/", import.meta.url);
const zip = new JSZip();
for (const path of ["multica.plugin.json", "ui/main.js"]) {
  zip.file(path, await readFile(new URL(path, artifact)));
}
const output = new URL("../dist/incident-copilot.zip", import.meta.url);
await writeFile(output, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
console.log("Created dist/incident-copilot.zip (manifest and bundled panel only).");
