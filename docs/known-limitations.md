# Known limitations

Everything here was observed in testing (see `benchmarks.md` and the test
suites), not assumed. "Loss" always means on **save**; viewing never changes
a file.

## Content the engine drops or changes when saving

| What | Formats | Behaviour | How the app helps |
|---|---|---|---|
| Chartsheets | XLSX | The chart survives but is moved onto an ordinary worksheet; the chartsheet itself is gone | Post-save warning ("chart sheets 1 → 0"), backup kept |
| Newer "extended" chart types (sunburst, treemap, waterfall, funnel, box-and-whisker, histogram) | DOCX/XLSX/PPTX | May be dropped (2 of 6 in `chartex.docx`) | Warning ("charts", "drawings/shapes"), backup |
| Slide animations | PPTX | Can be lost (`table_test.pptx`) | Warning ("animated slides"), backup |
| Images embedded inside comments | DOCX | Lost (`testComment.docx`) | Warning ("images"), backup |
| Merged ranges on thousands of *empty* cells | XLSX | Merges beyond roughly row 1,000 of otherwise empty rows are dropped | Warning ("merged cells"), backup |
| Unused pivot caches | XLSX | Dropped; pivot tables themselves are kept | none needed |
| A trailing empty paragraph | DOCX | Normalised away; no text is lost | Reported as "paragraphs N → N-1" |
| VBA procedure attributes (description, shortcut key) | XLSM | The macro project is rewritten: all modules and code are kept, per-procedure attributes are dropped | not detected by the post-save check |
| SmartArt | DOCX/PPTX | Diagram data is preserved; it is rendered and edited as grouped shapes, not as live SmartArt | — |
| Exact layout | all OOXML | Layout is LibreOffice's. With the bundled metric-compatible fonts it is close to MS Office, but complex Word layouts (floating tables, text wrapped around shapes) can differ | — |

The post-save check counts feature classes; it detects *dropped* content, not
restyling (a chart that survives with different colours is not flagged). If
you deliberately delete a chart, the same warning appears — that is expected.

## Formats

- **`.xlsb`** opens **view-only** (engine policy). Use *Save As* to convert to
  `.xlsx`.
- **CSV / TSV / TXT** open read-only with the engine's Text Import dialog and
  an *Edit* button; the engine asks to confirm that the format cannot store
  formatting before it lets you edit. Saving writes plain CSV/TXT.
- **Legacy `.doc` / `.xls` / `.ppt`** open, edit and save in place. The
  post-save check cannot inspect binary formats, so there is **no loss
  report** for them (a backup is still kept). One sample (`pictures.ppt`)
  fails to open; the app reports this and leaves the file untouched.
- **PDF** is viewed with pdf.js. You can add text, drawings, highlights and
  images as annotations and save a copy (the *Save* button downloads it). The
  page content itself (existing text, layout) cannot be edited, and form
  filling is whatever pdf.js supports. Scripts inside PDFs do not run with
  access to anything.
- **Password-protected** files are passed to the engine, which should prompt
  for the password. This path is **untested**, and such files cannot be
  verified after saving.
- **Macros never run.** Macro-enabled files open with a notice; the macro code
  is preserved on save (see table).
- Not supported: Visio, Publisher, Apple iWork, OneNote, e-mail formats.

## Behaviour you might not expect

- **Nothing is written until you save.** The engine's autosave and
  save-on-close are intercepted and discarded; closing a tab asks.
- **Saving rewrites the whole file** through the engine (it is not a patch),
  which is why the backup and the post-save check exist. Backups are in the
  app's data directory (`Help → Open Backups Folder`), newest 40 kept.
- **External changes:** if the file changed on disk since it was opened, the
  first save is refused so the editor can ask what to do. Implemented, but
  not covered by an automated test.
- **"What's new" pop-up** from Collabora appears once per engine version.
- **PDF export** shows the engine's PDF options dialog first.
- **Printing** is left to the editor's and pdf.js's own print commands and
  has **not been tested**. Exporting to PDF and printing that is the safe
  route.
- Files larger than **512 MB**, ZIP64 packages, and packages that expand to
  more than 1 GB are refused before the engine sees them.
- **Memory:** about 650 MB with nothing open (engine ~410 MB, UI ~240 MB),
  about 1.2 GB with three small documents, about 1.4 GB after adding a
  150,000-row workbook. The engine is ~790 MB on disk.

## Platform and security caveats

- **Linux x86-64 only** today. The engine (`coolwsd`) does not run natively
  on Windows; see `decision.md` → "Windows later".
- **Requires `bubblewrap`.** Without it the app refuses to start the engine;
  PDFs still work. On kernels without Landlock (before 5.13) the engine
  still runs inside bubblewrap but without per-document isolation.
- **Chromium sandbox in development mode.** On Ubuntu 24.04+ an unpackaged
  Electron cannot start Chromium's sandbox without a root-owned helper.
  `npm start` then runs the UI with `--no-sandbox` and prints the one-time
  `sudo` command that fixes it. The `.deb` package configures the helper at
  install time. AppImage builds have the same restriction as development
  mode. Documents are parsed in the separately sandboxed engine either way;
  PDFs are parsed by pdf.js (JavaScript) in the UI process.
- **Engine isolation relies on** bubblewrap (no network, no view of your home
  directory) plus Landlock per document. The engine's stronger chroot/mount
  namespace jails need privileges a desktop app does not have.
- **Other local programs** running as you could talk to the app's loopback
  ports. Document access still requires an unguessable per-document token,
  and the file-access (WOPI) endpoint is a Unix socket readable only by you.
- The engine is the **CODE development edition**: no vendor support, and its
  security fixes arrive only when `app/engine.lock.json` is bumped.
- View fidelity was judged by inspection of rendered pages; there was no MS
  Office installation to compare against pixel-for-pixel.
