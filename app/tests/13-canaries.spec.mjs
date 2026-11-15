// The sandbox proof kit's canary documents, as a regression test: opening
// and converting them must not produce a single request.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { close, expect, open, repoRoot, snapshot, test, trap } from "./helpers.mjs";

test("canary documents reach nothing when opened or converted", async ({ ctx }) => {
  test.setTimeout(300_000);
  const listener = await trap();
  try {
    const dir = path.join(ctx.work, "canaries");
    execFileSync("uv", ["run", "python", path.join(repoRoot, "tools/sandbox-proof/make_canaries.py"), "--port", String(listener.port), "--out", dir], { cwd: repoRoot, stdio: "ignore" });
    const files = fs.readdirSync(dir).sort().map((name) => path.join(dir, name));
    expect(files.map((f) => path.extname(f))).toEqual([".docx", ".html", ".md", ".odt", ".pdf", ".svg", ".xlsx"]);
    // The canaries really do carry the addresses.
    expect(fs.readFileSync(path.join(dir, "canary.html"), "utf8")).toContain(`http://127.0.0.1:${listener.port}/html/image.png`);

    for (const file of files) {
      const { result, tab } = await open(ctx, file);
      expect(result.ok, `${path.basename(file)}: ${result.error}`).toBe(true);
      expect(tab.loaded, `${path.basename(file)}: ${tab.error}`).toBe(true);
      await ctx.page.waitForTimeout(1500);
      const box = await ctx.page.locator("#stage").boundingBox();
      await ctx.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await ctx.page.waitForTimeout(500);
      await close(ctx, result.id);
    }

    const outDir = path.join(ctx.work, "canary-out");
    fs.mkdirSync(outDir);
    const convertible = files.filter((f) => /\.(docx|xlsx|odt|html|md)$/.test(f));
    await ctx.page.evaluate(() => window.lsTest.convert.clear());
    await ctx.page.evaluate((f) => window.lsTest.convert.addFiles(f), convertible);
    await ctx.page.evaluate((d) => window.lsTest.convert.setOutDir(d), outDir);
    await ctx.page.evaluate(() => window.lsTest.convert.setTarget("all", "pdf"));
    let run = await ctx.page.evaluate(() => window.lsTest.convert.start());
    if (!run.started) run = await ctx.page.evaluate(() => window.lsTest.convert.start());
    expect(run.results.map((r) => r.status)).toEqual(convertible.map(() => "done"));
    await ctx.page.waitForTimeout(1000);

    expect(listener.hits).toEqual([]);
    expect((await snapshot(ctx)).engine.state).toBe("ready");
  } finally {
    await listener.close();
  }
});
