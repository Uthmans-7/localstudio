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
- **CSV / TSV** are imported with the engine's detected settings
  (character set, separator, quoting) and **formulas are never evaluated**:
  a cell containing `=1+1` stays that text. Use *Import options…* to reopen
  the file and choose the settings yourself. The engine still opens them
  read-only with an *Edit* button and asks to confirm that the format cannot
  store formatting. Saving writes plain CSV **with LF line endings, even if
  the file had CRLF**, and pads every row to the same number of columns.
- **Legacy `.doc` / `.xls` / `.ppt`** open, edit and save in place. Their
  loss report is produced indirectly: the original and the saved file are
  both converted to the modern format in the engine and those are compared.
  It therefore reports what the *conversion* can see, costs a second or two
  after each save, and is unavailable if the engine cannot convert the
  file. One sample (`pictures.ppt`) fails to open; the app reports this and
  leaves the file untouched.
- **PDF** is viewed with pdf.js in a sandboxed frame. You can add text,
  drawings, highlights and images as annotations and fill forms; *Save*
  writes them into the file (with a backup), *Save As* writes a copy. The
  page content itself (existing text, layout) cannot be edited. **JavaScript
  inside PDFs never runs**, so forms that calculate or validate with scripts
  will not do so. **Links in PDFs are not followed.** Printing from the
  viewer and the signature tool are turned off. There is no content check
  after saving a PDF (only that a PDF was written). Very large PDFs are
  parsed inside their own tab without a background worker, so that tab can
  be sluggish while loading; the rest of the app is unaffected. Viewer
  preferences (zoom, sidebar) are not remembered between sessions.
- **Password-protected** files are passed to the engine, which should prompt
  for the password. This path is **untested**, and such files cannot be
  verified after saving.
- **Macros never run.** Macro-enabled files open with a notice; the macro code
  is preserved on save (see table).
- Not supported: Visio, Publisher, Apple iWork, OneNote, e-mail formats.

## Text, code and Markdown

- **Size:** files over **20 MB open read-only**; over **5 MB** there is no
  syntax highlighting and no syntax check on save; over **256 MB** they are
  refused. Read-only files use a simpler find bar (plain text, optional
  match case, no regular expressions, no replace). Toggling word wrap on a
  100 MB file takes 1–2 seconds.
- **Encodings:** UTF-8 (with or without BOM) and UTF-16 LE/BE are detected
  and preserved. Anything else that is not valid UTF-8 is treated as
  **Windows-1252**; a file in another legacy encoding (Shift-JIS, KOI8-R,
  Windows-1256 Arabic…) will show wrong characters, though saving it
  unchanged writes the same bytes back. UTF-32 is refused. If you type
  characters Windows-1252 cannot hold, the file is saved as UTF-8 and the
  app says so.
- **Line endings:** the dominant style is kept. A file that **mixes** styles
  is normalised to the dominant one on save (a warning is shown on open).
- **Syntax checks** (JSON, YAML, XML, TOML) run only when saving and only
  report the first few errors; INI, logs and plain text are not checked. XML
  is checked for well-formedness, not against a schema or DTD. JSON with
  comments (JSONC) is reported as invalid.
- **Markdown preview:** raw HTML in the source is shown as text, not
  rendered. Links are displayed but **never opened**. Only images embedded
  as `data:` PNG/JPEG/GIF/WebP are shown; images referenced by file path or
  web address appear as a labelled placeholder. No task-list checkboxes,
  footnotes or maths. The preview is off above 2 MB.
- **HTML preview** is a sanitised rendering, not a browser: scripts,
  frames, forms and form controls, audio/video, and plug-in content are
  removed; links are shown but never opened; images appear only if embedded
  as `data:` PNG/JPEG/GIF/WebP; stylesheets and fonts referenced by address
  are not loaded, and `@import`/`url()` in the page's own CSS are stripped.
  Pages that depend on JavaScript or external CSS will look bare. The
  **source is saved exactly as typed** — sanitising applies to the preview
  only. The app opens HTML as text here; it is not sent to the office
  engine unless you use Convert.
- Line-direction is detected per line; there is no manual RTL/LTR switch.
- Editor preferences (wrap, layout) are not remembered between sessions:
  the sandboxed frame has no storage.

## Images

- **View only.** Rotation and zoom affect the display, not the file.
- Images over **120 megapixels**, files over 256 MB (SVG: 32 MB), and
  **BigTIFF** are refused.
- **TIFF** is decoded by UTIF.js: common compressions work (uncompressed,
  LZW, Deflate, PackBits, CCITT Group 3/4, JPEG); unusual variants (JPEG
  2000, some tiled/planar or 16-bit/float layouts) may fail or look wrong.
  Embedded colour profiles are ignored. UTIF.js was last released in 2022.
- **SVG** is rendered as a static picture: scripts, links, animations driven
  by script, and anything it references externally (images, fonts,
  stylesheets) do not load, so such a file can look incomplete.
- A truncated PNG/JPEG/GIF is shown as far as it decodes, with a warning.
- No colour management controls, EXIF display, or EXIF-based auto-rotation
  beyond what the browser applies itself.
- HEIC/HEIF, AVIF, BMP, ICO, PSD and camera RAW are not supported.

## Convert

- **PDF to Word/Excel/PowerPoint is not offered** (see `decision.md` for
  why). PDFs can only be merged, split, and have pages extracted or
  reordered.
- **Password-protected PDFs** cannot be merged, split or reordered.
  Merging or extracting pages can drop document-level extras (bookmarks,
  named destinations, some form data); page content is kept.
- **CSV output** contains the first sheet only, with values instead of
  formulas. **TXT output** starts with a UTF-8 byte-order mark.
- **Slides to PNG** renders each slide 1920 pixels wide through PDF;
  animations, notes and transitions are not represented.
- **Image conversion** covers PNG, JPEG and WebP only (not GIF, TIFF or
  SVG). JPEG and WebP are written at quality 0.92; metadata (EXIF, colour
  profiles) is not carried over; animated WebP becomes a still.
- **Images to PDF** makes each page the size of its image at 96 pixels per
  inch; there are no margin or paper-size options.
- **Markdown to DOCX/PDF** goes through HTML and the office engine, so the
  result is plainly styled; images referenced by path or address are not
  included.
- **HTML to ODT** is converted through DOCX, because the engine otherwise
  writes a "web" variant of OpenDocument that is not a normal `.odt`.
- Conversions run **one at a time**. *Cancel* stops the job in progress and
  skips the rest; files already written stay. A stuck job is stopped after
  a few minutes.
- Converted office files inherit every engine limitation listed above
  (chartsheets, extended charts, animations, and so on).
- Dropping files onto the Convert screen is wired up but not covered by an
  automated test; adding files through the button and the conversions
  themselves are.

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
