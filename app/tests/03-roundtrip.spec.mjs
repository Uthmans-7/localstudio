// Open -> edit through the engine -> save -> verify.
// The app's own post-save check must report exactly the losses listed here.
// Saved files are kept in test-out/roundtrip/ and re-verified independently
// by the Python tests (tests/test_outputs.py).
import fs from "node:fs";
import path from "node:path";
import { close, corpus, edit, expect, keep, open, save, test, workCopy } from "./helpers.mjs";

// file -> feature classes the engine is known to drop (see docs/known-limitations.md)
const CASES = {
  // One trailing empty paragraph is normalised away; no text is lost.
  "generated/complex.docx": ["paragraphs"],
  "generated/complex.xlsx": [],
  "generated/complex.pptx": [],
  "generated/rtl_urdu_arabic.docx": [],
  "generated/native.odt": [],
  "generated/native.ods": [],
  "generated/simple.csv": [],
  "generated/unicode_rtl.csv": [],
  "real/SampleDoc.doc": [],
  "real/SampleSS.xls": [],
  "real/SampleShow.ppt": [],
  "real/SampleSS.ods": [],
  "real/ExcelPivotTableSample.xlsx": [],
  "real/ConditionalFormattingSamples.xlsx": [],
  "real/DataValidationEvaluations.xlsx": [],
  "real/Tables.xlsx": [],
  "real/WithThreeCharts.xlsx": [],
  "real/SimpleMacro.xlsm": [],
  "real/SimpleMacro.docm": [],
  "real/bug56075-changeTracking_on.docx": [],
  "real/headerFooter.docx": [],
  "real/footnotes.docx": [],
  "real/FieldCodes.docx": [],
  "real/SmartArt.pptx": [],
  "real/bar-chart.pptx": [],
  "real/themes.pptx": [],
  "real/testComment.docx": ["images"],
  "real/table_test.pptx": ["animated slides"],
  "real/WithChartSheet.xlsx": ["chart sheets", "merged cells"],
  "real/chartex.docx": ["drawings/shapes", "charts"],
};

for (const [rel, knownLosses] of Object.entries(CASES)) {
  test(`edit + save ${rel}`, async ({ ctx }) => {
    const source = path.join(corpus, rel);
    const file = workCopy(ctx, source, `rt-${path.basename(rel)}`);
    const original = fs.readFileSync(file);
    const { result, tab } = await open(ctx, file);
    expect(result.ok, result.error).toBe(true);
    expect(tab.loaded && !tab.failed, tab.error || "").toBe(true);

    await edit(ctx, result.id, file);
    const saved = await save(ctx, result.id);

    const onDisk = fs.readFileSync(file);
    expect(onDisk.length).toBeGreaterThan(0);
    expect(onDisk.equals(original)).toBe(false);
    // A backup of the pre-save file exists and is byte-identical to it.
    expect(saved.backupPath).toBeTruthy();
    expect(fs.readFileSync(saved.backupPath).equals(original)).toBe(true);
    expect(saved.error, saved.error).toBeFalsy();
    if (result.canVerify) {
      expect(saved.verified).toBe(true);
      expect(saved.losses.map((l) => l.feature).sort()).toEqual([...knownLosses].sort());
    }
    keep("roundtrip", file, path.basename(rel));
    await close(ctx, result.id);
  });
}
