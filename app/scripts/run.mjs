#!/usr/bin/env node
// Development launcher. Starts Electron with the Chromium sandbox when the
// system allows it, and explains what to do when it does not.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const electron = createRequire(import.meta.url)("electron");

/** Can Chromium's sandbox initialise for an unpackaged Electron binary? */
export function sandboxUsable() {
  if (process.platform !== "linux") return true;
  const helper = path.join(path.dirname(electron), "chrome-sandbox");
  try {
    const stat = fs.statSync(helper);
    if (stat.uid === 0 && (stat.mode & 0o4000) !== 0) return true; // setuid-root helper
  } catch {
    /* no helper */
  }
  try {
    const restricted = fs.readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim();
    if (restricted === "1") return false; // Ubuntu 24.04+: needs helper or an AppArmor profile
  } catch {
    /* knob absent: user namespaces are governed by the next check */
  }
  try {
    return fs.readFileSync("/proc/sys/kernel/unprivileged_userns_clone", "utf8").trim() !== "0";
  } catch {
    return true;
  }
}

export function electronArgs(extra = []) {
  const args = [appDir, ...extra];
  if (!sandboxUsable()) {
    const helper = path.join(path.dirname(electron), "chrome-sandbox");
    console.warn(
      "\n[LocalStudio] WARNING: the Chromium sandbox cannot start on this system for a\n" +
        "development build, so the UI is running with --no-sandbox. Documents are still\n" +
        "parsed inside the separately sandboxed office engine. To enable the Chromium\n" +
        "sandbox in development, run once:\n\n" +
        `  sudo chown root:root "${helper}" && sudo chmod 4755 "${helper}"\n\n` +
        "Installed packages (.deb) configure this automatically.\n"
    );
    args.unshift("--no-sandbox");
  }
  return args;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const child = spawn(electron, electronArgs(process.argv.slice(2)), { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
}
