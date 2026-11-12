// Hostile and broken files: blocked before the engine, or failed cleanly.
import fs from "node:fs";
import path from "node:path";
import { close, corpus, expect, open, snapshot, test, workCopy } from "./helpers.mjs";

const BLOCKED = {
  "billion_laughs.docx": /XML entities/,
  "corrupt_ole.doc": /damaged/,
  "empty.xlsx": /empty/,
  "missing_content_types.xlsx": /not a recognisable office document/,
  "not_a_zip.docx": /not a valid/,
  "path_traversal.docx": /unsafe path/,
  "random_bytes.pptx": /not a valid/,
  "truncated.docx": /damaged or incomplete/,
  "xxe.docx": /XML entities/,
  "zip_bomb.xlsx": /zip bomb/,
};
const FAILS_IN_VIEWER = ["broken_xml.xlsx", "corrupt.pdf"];

for (const [name, message] of Object.entries(BLOCKED)) {
  test(`blocked before the engine: ${name}`, async ({ ctx }) => {
    const source = path.join(corpus, "malformed", name);
    test.skip(!fs.existsSync(source), "run tools/make_corpus.py to generate this file");
    const { result } = await open(ctx, workCopy(ctx, source));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(message);
    expect((await snapshot(ctx)).tabs).toHaveLength(0);
  });
}

for (const name of FAILS_IN_VIEWER) {
  test(`fails cleanly when opened: ${name}`, async ({ ctx }) => {
    const file = workCopy(ctx, path.join(corpus, "malformed", name));
    const before = fs.readFileSync(file);
    const { result, tab } = await open(ctx, file);
    expect(result.ok).toBe(true);
    expect(tab.failed).toBe(true);
    expect(tab.banners.some((b) => b.kind === "error")).toBe(true);
    await close(ctx, result.id);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect((await snapshot(ctx)).engine.state).toBe("ready");
  });
}

test("content/extension mismatch is detected and opened by content", async ({ ctx }) => {
  const { result, tab } = await open(ctx, workCopy(ctx, path.join(corpus, "malformed", "wrong_extension.xlsx")));
  expect(result.ok).toBe(true);
  expect(result.warnings.join(" ")).toMatch(/content is DOCX/);
  expect(tab.loaded).toBe(true);
  await close(ctx, result.id);
});

test("unsupported file types are refused", async ({ ctx }) => {
  const file = path.join(ctx.work, "program.exe");
  fs.writeFileSync(file, "MZ");
  const { result } = await open(ctx, file);
  expect(result.ok).toBe(false);
});

test("nothing escaped: traversal probe was not written, engine still healthy", async ({ ctx }) => {
  expect(fs.existsSync("/tmp/localstudio_traversal_probe.txt")).toBe(false);
  expect((await snapshot(ctx)).engine.state).toBe("ready");
});
