// Always test against freshly built viewer bundles.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export default function globalSetup() {
  const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  execFileSync(process.execPath, [path.join(appDir, "scripts/build-viewers.mjs")], { stdio: "inherit" });
}
