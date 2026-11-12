// Formulas must be calculated by the engine, and recalculated after an edit.
// The saved workbooks are checked cell-by-cell in tests/test_outputs.py.
import path from "node:path";
import { close, corpus, expect, keep, open, save, str, test, uno, waitFor, workCopy } from "./helpers.mjs";

test("formulas without cached values are calculated on open and saved", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(corpus, "generated", "complex.xlsx"), "formulas-open.xlsx");
  const { result, tab } = await open(ctx, file);
  expect(tab.loaded).toBe(true);
  // Touch an unrelated cell so the workbook is saved with calculated values.
  await uno(ctx, result.id, ".uno:GoToCell", { ToPoint: str("$Layout.$J$1") });
  await uno(ctx, result.id, ".uno:EnterString", { StringName: str("touched") });
  await waitFor(ctx, result.id, "tab.dirty");
  const saved = await save(ctx, result.id);
  expect(saved.losses).toEqual([]);
  keep("formulas", file, "calculated.xlsx");
  await close(ctx, result.id);
});

test("changing an input recalculates dependent formulas", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(corpus, "generated", "complex.xlsx"), "formulas-edit.xlsx");
  const { result, tab } = await open(ctx, file);
  expect(tab.loaded).toBe(true);
  // Data!B2: 10 -> 1010. SUM(B2:B11) must go from 550 to 1550, and so on.
  await uno(ctx, result.id, ".uno:GoToCell", { ToPoint: str("$Data.$B$2") });
  await uno(ctx, result.id, ".uno:EnterString", { StringName: str("1010") });
  await waitFor(ctx, result.id, "tab.dirty");
  const saved = await save(ctx, result.id);
  expect(saved.losses).toEqual([]);
  keep("formulas", file, "recalculated.xlsx");
  await close(ctx, result.id);
});

test("ODS formulas are calculated", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(corpus, "generated", "native.ods"), "formulas.ods");
  const { result, tab } = await open(ctx, file);
  expect(tab.loaded).toBe(true);
  await uno(ctx, result.id, ".uno:GoToCell", { ToPoint: str("$A$1") });
  await uno(ctx, result.id, ".uno:EnterString", { StringName: str("100") });
  await waitFor(ctx, result.id, "tab.dirty");
  await save(ctx, result.id);
  keep("formulas", file, "recalculated.ods");
  await close(ctx, result.id);
});
