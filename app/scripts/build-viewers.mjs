#!/usr/bin/env node
// Bundle the built-in viewers (text/Markdown editor, image viewer) into
// self-contained scripts under src/renderer/viewers/dist/, together with
// the licence texts of every third-party package that ends up inside them.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(appDir, "src/renderer/viewers/dist");
const entries = ["text", "image", "pdf-host", "convert"].filter((name) => fs.existsSync(path.join(appDir, `src/viewers/${name}.js`)));

fs.rmSync(outDir, { recursive: true, force: true });
const result = await build({
  absWorkingDir: appDir,
  entryPoints: entries.map((name) => `src/viewers/${name}.js`),
  outdir: outDir,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome120",
  minify: true,
  legalComments: "none",
  metafile: true,
  logLevel: "warning",
});

// Third-party notices for exactly what was bundled.
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  const match = /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (match) packages.set(match[1], path.join(appDir, "node_modules", match[1]));
}
let notices = "Third-party software bundled into the LocalStudio viewers\n";
for (const [name, dir] of [...packages].sort()) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const licenceFile = fs.readdirSync(dir).find((f) => /^(licen[sc]e|copying)(\.|$)/i.test(f));
  notices += `\n${"=".repeat(78)}\n${name} ${pkg.version} — ${typeof pkg.license === "string" ? pkg.license : "see below"}\n${"=".repeat(78)}\n`;
  notices += licenceFile ? fs.readFileSync(path.join(dir, licenceFile), "utf8").trim() + "\n" : "(no licence file in package)\n";
}
fs.writeFileSync(path.join(outDir, "THIRD-PARTY-LICENSES.txt"), notices);

for (const name of entries) {
  const size = fs.statSync(path.join(outDir, `${name}.js`)).size;
  console.log(`viewers: ${name}.js ${(size / 1024).toFixed(0)} KB`);
}
console.log(`viewers: ${packages.size} bundled packages listed in THIRD-PARTY-LICENSES.txt`);
