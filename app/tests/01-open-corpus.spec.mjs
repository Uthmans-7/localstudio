// Every valid corpus file must open in the app (or fail in a documented way).
import fs from "node:fs";
import path from "node:path";
import { close, corpusFiles, expect, open, outRoot, snapshot, test, workCopy } from "./helpers.mjs";

// Files the engine is known not to open; they must fail cleanly, not hang.
const KNOWN_UNOPENABLE = new Set(["pictures.ppt"]);
const loadTimes = {};

test.afterAll(() => {
  fs.mkdirSync(outRoot, { recursive: true });
  fs.writeFileSync(path.join(outRoot, "load-times.json"), JSON.stringify(loadTimes, null, 2));
});

for (const folder of ["generated", "real"]) {
  for (const source of corpusFiles(folder)) {
    const name = path.basename(source);
    test(`open ${folder}/${name}`, async ({ ctx }) => {
      const file = workCopy(ctx, source);
      const before = fs.readFileSync(file);
      const { result, tab } = await open(ctx, file);
      expect(result.ok, result.error).toBe(true);
      if (KNOWN_UNOPENABLE.has(name)) {
        expect(tab.failed).toBe(true);
      } else {
        expect(tab.failed, tab.error || "").toBe(false);
        expect(tab.loaded).toBe(true);
        loadTimes[`${folder}/${name}`] = { ms: tab.loadMs, bytes: before.length };
        if (result.kind === "pdf") expect(tab.pages).toBeGreaterThan(0);
      }
      await close(ctx, result.id);
      // Viewing alone must never modify the file.
      expect(fs.readFileSync(file).equals(before)).toBe(true);
      expect((await snapshot(ctx)).engine.state).toBe("ready");
    });
  }
}
