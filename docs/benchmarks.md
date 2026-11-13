# Benchmarks: ONLYOFFICE core vs LibreOffice core (Collabora)

Run on 2026-11-13, Ubuntu 26.04, 8 cores, 15 GB RAM. Both engines ran in
containers on a Docker `--internal` network (no route to the internet), so
every result below was produced offline.

| | Candidate A | Candidate B |
|---|---|---|
| Engine | ONLYOFFICE Docs **10.0.0-169** (`x2t`) | Collabora Online CODE **26.04.6.1** (LibreOffice core via LibreOfficeKit) |
| How it was driven | `x2t file → Editor.bin container → file` — the two conversions an edit session performs on open and on save | `POST /cool/convert-to/<same format>` — load and save through the same filters an edit session uses |

Reproduce: `uv run python tools/bench_engines.py collabora --pdf` and
`uv run python tools/bench_engines.py onlyoffice`. Raw output:
`bench-out/<engine>/results.json`.

## Corpus

89 files in `test-files/`:

- `real/` — 50 files authored by genuine MS Office builds (Apache POI
  test-data, Apache-2.0): pivot tables, SmartArt, extended ("chartex")
  charts, chartsheets, conditional formatting, data validation, tracked
  changes, comments, footnotes, field codes, headers/footers, macros
  (`.docm`/`.xlsm`), legacy `.doc`/`.xls`/`.ppt`, `.xlsb`, `.ods`.
- `generated/` — 14 deterministic files (`tools/make_corpus.py`): a DOCX,
  XLSX and PPTX each combining charts, images, merged cells, conditional
  formatting, data validation, tables, header/footer, comments, tracked
  changes and Urdu/Arabic RTL text; 18 formulas with known answers and **no
  cached values**; large files (150,000-row XLSX with 450k formulas,
  300,000-row CSV, ~6,000-paragraph DOCX); native ODT/ODS/ODP; CSV variants.
- `malformed/` — 14 hostile or broken files: truncated ZIP, empty file, text
  renamed `.docx`, random bytes, wrong extension, XXE probe, billion-laughs
  entity bomb, 600 MB zip bomb, path-traversal entry name, broken XML, missing
  `[Content_Types].xml`, corrupt OLE, corrupt PDF.

## Method for "did the save preserve content"

`tools/fingerprint.py` parses the XML parts of a package and counts ~20
feature classes per format (charts, chartsheets, images, SmartArt, merged
cells, conditional-format rules, data validations, formulas, pivot tables and
caches, tables, defined names, comments, tracked insertions/deletions,
headers/footers with text, footnotes, fields, RTL paragraphs/sheets, hidden
sheets, macros, slide notes, animations, text length…). A feature whose count
drops after the round trip is reported as a loss. Legacy binary files are
compared by converting both original and round-tripped copy to OOXML.

Limits of the method: it detects *dropped* content, not subtle restyling; and
for ONLYOFFICE it exercises `x2t` but not the JavaScript editor's own
serialiser, so ONLYOFFICE's real-session losses can only be equal or worse.

## Results

### Open + save (62 valid files; PDF/PNG excluded)

| | ONLYOFFICE 10.0 | LibreOffice core (CODE 26.04) |
|---|---|---|
| Opened and saved in the original format | 52 / 62 | **60 / 62** |
| …with no detected loss | 46 | **52** |
| …with a detected loss | 6 | 8 |
| Crashes | **1 segfault** (exit 139) writing `generated/complex.pptx` back | 0 |
| Could not save in original format | all 8 `.doc` / `.ppt` files — `x2t` has no DOC/PPT writer (exit 80); must "save as" OOXML | `.xlsb` (opens; saves as `.xlsx`) |
| Could not open | `native_empty.odp` | `pictures.ppt` |

### Losses found

| File / feature | ONLYOFFICE | LibreOffice core |
|---|---|---|
| Chartsheets (`SimpleScatterChart.xlsx`, `WithChartSheet.xlsx`) | lost (1→0) | lost (1→0; chart is moved onto a normal sheet) |
| Extended charts (`chartex.docx`, 6 charts incl. sunburst/treemap) | charts kept, **2 fallback images dropped** | **2 of 6 charts dropped** |
| Slide animation (`table_test.pptx`) | kept | **lost** |
| Image inside a comment (`testComment.docx`) | kept | **lost** |
| 50,000 merges on *empty* cells (`57893-many-merges.xlsx`) | kept | merges beyond row 1001 dropped (no cell data involved) |
| ODS header/footer (`SampleSS.ods`) | **lost** (2→0, 2→0) | kept |
| Conditional-format rules (`NewStyleConditionalFormattings.xlsx`) | 22→21 | kept |
| Unused pivot caches (`WithChartSheet.xlsx`) | kept | 3→1 (pivot tables themselves kept) |
| Trailing empty paragraph (`complex.docx`) | kept | 37→36 (no text lost) |
| Pivot tables, SmartArt parts, tracked changes, comments, footnotes, fields, data validation, tables, defined names, macros, hidden sheets, RTL | all kept | all kept |

### Formulas

All 18 formulas in `complex.xlsx` (SUMIF, COUNTIFS, VLOOKUP, INDEX/MATCH,
SUMPRODUCT, PMT, TEXT/DATE, IFERROR, DATEDIF, defined name, STDEV…) were
written with no cached value. LibreOffice core computed every one to the
expected result (verified in the rendered PDF and later in automated tests).
ONLYOFFICE recalculation happens in its JS editor, which this harness cannot
run headless; not measured.

### Hostile input

| | ONLYOFFICE `x2t` | LibreOffice core |
|---|---|---|
| Rejected with an error | 3 / 12 | **9 / 12** |
| Accepted and produced output | truncated ZIP, text-as-docx, broken XML, missing content types (**silently wrote a gutted 1-sheet workbook**: 19 formulas→0, 3 charts→0), XXE, entity bomb, path traversal, zip bomb, empty | empty file and text-as-docx (opened as an empty/plain document), zip bomb (inflated, 0.35 s) |
| XXE probe leaked `/etc/passwd`? | no | no (file rejected) |
| Path traversal wrote outside the work dir? | no | no (file rejected) |

Neither engine was exploited, but `x2t` is far more willing to turn a damaged
file into a "valid" emptier one — exactly the silent-loss behaviour we must
avoid. Either way the app does its own pre-flight checks before an engine
sees a file.

### Time and memory

| File | ONLYOFFICE `x2t` (in + out) | LibreOffice core (load + save) |
|---|---|---|
| `complex.xlsx` (17 KB) | 0.23 s | 0.29 s |
| `large.docx` (~6,000 paragraphs) | 0.40 s | 2.86 s (includes full pagination) |
| `large.xlsx` (150k rows, 450k formulas) | 4.91 s / 313 MB | 6.85 s (includes full recalculation) / ~+550 MB |
| `large.csv` (300k rows) | 6.33 s / **1,097 MB** | **1.60 s** / ~+100 MB |
| `themes.pptx` | 0.37 s | 4.50 s |

Memory is the container's cgroup peak. The numbers are **not like-for-like**:
ONLYOFFICE figures cover only the converter — the JS editor that would then
hold the document in a browser heap (and recalculate) is not included, and
that is where its reported multi-GB blow-ups occur. The Collabora container
idles at ~560 MB (server + pre-spawned document processes + page cache) and
its figures include layout and recalculation.

### View fidelity

PDF exports from LibreOffice core were rasterised and inspected
(`bench-out/png/`): heading styles, table with merged cells, picture,
bullets/numbering, tracked-change colouring, comment marker, header/footer
with page numbers, landscape section, Urdu/Arabic shaping and direction,
colour scales, data bars, charts, SmartArt shapes all render correctly with
Carlito/Caladea substituting Calibri/Cambria. No MS Office installation was
available to diff against pixel-for-pixel, so "close to MS Office" is judged
by inspection, not measured.

### Running without Docker or root (required for a desktop app)

- **LibreOffice core / Collabora**: the 17 CODE `.deb` packages (286 MB
  download, 790 MB unpacked) extract with `dpkg-deb -x`; `coolwsd` then runs
  as the normal user inside a `bubblewrap` sandbox, confines document
  processes with Landlock, listens on loopback only, and converted
  `complex.docx` to PDF (HTTP 200). Verified on this machine.
- **ONLYOFFICE**: the editors need either the Document Server service stack
  or a re-implementation of the server side around `x2t` (CryptPad-style),
  using editor internals that are not a supported API. Not attempted beyond
  the converter after the results above.

## Follow-up: the chosen engine inside the finished app

Measured through the real application (`app/tests`, headless Electron,
engine in its bubblewrap sandbox), not through the converter endpoint.

| Measure | Result |
|---|---|
| Engine start, first run ever (builds system template) | ~6.5 s |
| Engine start, later runs | ~3 s |
| Open → document loaded, 62 corpus files | median 0.73 s, 90th percentile 1.4 s |
| `large.xlsx` (150k rows, 450k formulas) | 5.6 s |
| `large.csv` (300k rows) | 4.2 s (includes confirming the import dialog) |
| `large.docx` (~6,000 paragraphs) | 1.6 s |
| `themes.pptx` | 6.0 s |
| Memory, no documents | engine 410 MB + UI 241 MB |
| Memory, 3 small documents | engine 591 MB + UI 570 MB |
| Memory, plus `large.xlsx` | engine 789 MB + UI 646 MB |

Memory is proportional set size summed over the process trees.

Edit-and-save through the app (30 files, a real edit made via the engine,
then saved in the original format) reproduced the converter results above:
26 files with no detected loss, and exactly the documented losses for
`chartex.docx`, `WithChartSheet.xlsx`, `table_test.pptx` and
`testComment.docx`. Saved files were re-opened with independent Python
libraries: the edit is present, all 18 formulas hold the correct calculated
value, and changing one input recalculated its dependants (SUM 550 → 1550).

Corrections to earlier notes in this file:

- One "expected" formula value in the first corpus was wrong (SUMPRODUCT,
  6187.5; the correct value is 5775, which is what the engine computed). The
  corpus was fixed; the engine was right throughout.
- The 10-document limit question is settled by the engine's own
  configuration text: outside "home mode" there is no limit on open
  documents or connections.
- A ~20 s stall on the second document after start, caused by the engine's
  fallback path between jail mechanisms, was removed by configuring Landlock
  directly (`security.capabilities=false`).

## Conclusion

LibreOffice core opens more of the corpus, never crashed, saves every format
family back in place (including legacy and ODF), rejects damaged input
instead of quietly emptying it, calculates formulas natively, and runs
rootless with a clean integration seam. ONLYOFFICE keeps a few OOXML-only
features that LibreOffice drops (slide animations, images in comments,
extended-chart XML), but crashed on one file, cannot write DOC/PPT, loses ODS
headers/footers, and is much harder to embed. See `decision.md`.
