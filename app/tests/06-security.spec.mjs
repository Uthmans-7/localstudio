// Offline and isolation guarantees.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { close, corpus, expect, open, test, viewerFrame, workCopy } from "./helpers.mjs";

test("the UI cannot reach the internet", async ({ ctx }) => {
  const outcome = await ctx.page.evaluate(async () => {
    try {
      await fetch("https://example.com/", { mode: "no-cors" });
      return "reached";
    } catch (err) {
      return `blocked: ${err.message}`;
    }
  });
  expect(outcome).toMatch(/^blocked/);
});

test("the shell page exposes no Node.js or Electron internals", async ({ ctx }) => {
  const leaked = await ctx.page.evaluate(() => ({
    require: typeof window.require,
    process: typeof window.process,
    api: Object.keys(window.localstudio).sort(),
  }));
  expect(leaked.require).toBe("undefined");
  expect(leaked.process).toBe("undefined");
  expect(leaked.api).not.toContain("ipcRenderer");
});

test("the engine runs in its own network namespace as an unprivileged user", async ({ ctx }) => {
  const { result } = await open(ctx, workCopy(ctx, path.join(corpus, "generated", "simple.csv"), "ns.csv"));
  // Match the engine by its in-sandbox path (anchored, so that bubblewrap's
  // own command line and unrelated coolwsd processes do not match).
  const pids = execFileSync("pgrep", ["-f", "^/opt/localstudio-engine/usr/bin/coolwsd"]).toString().trim().split("\n");
  expect(pids.length).toBeGreaterThan(0);
  let compared = 0;
  for (const pid of pids) {
    let engineNs;
    try {
      engineNs = fs.readlinkSync(`/proc/${pid}/ns/net`);
    } catch {
      continue; // not inspectable from outside its user namespace
    }
    expect(engineNs).not.toBe(fs.readlinkSync("/proc/self/ns/net"));
    compared++;
  }
  // The bubblewrap parent is always ours to inspect: it must request net isolation.
  const bwrap = execFileSync("pgrep", ["-af", "bwrap .*--unshare-net"]).toString();
  expect(bwrap).toContain("--unshare-net");
  expect(bwrap).not.toContain(process.env.HOME + " ");
  expect(compared).toBeGreaterThan(0);
  await close(ctx, result.id);
});

test("document frames cannot call the app bridge", async ({ ctx }) => {
  const { result } = await open(ctx, workCopy(ctx, path.join(corpus, "generated", "minimal.pdf"), "bridge.pdf"));
  const frame = await viewerFrame(ctx, result.id);
  const probe = await frame.evaluate(() => {
    const attempt = (fn) => {
      try {
        return String(fn());
      } catch (err) {
        return `blocked:${err.name}`;
      }
    };
    return { own: typeof window.localstudio, parent: attempt(() => typeof window.parent.localstudio), top: attempt(() => typeof window.top.localstudio) };
  });
  expect(probe).toEqual({ own: "undefined", parent: "blocked:SecurityError", top: "blocked:SecurityError" });
  await close(ctx, result.id);
});

test("PDF bytes are not served without the per-document token", async ({ ctx }) => {
  const { result } = await open(ctx, workCopy(ctx, path.join(corpus, "generated", "minimal.pdf"), "token.pdf"));
  const status = await ctx.page.evaluate(async (id) => (await fetch(`/pdf/${id}?t=wrong`)).status, result.id);
  expect(status).toBe(403);
  await close(ctx, result.id);
});
