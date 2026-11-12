# Decision

## Chosen stack

| Concern | Choice |
|---|---|
| Word / Excel / PowerPoint / OpenDocument / legacy / CSV engine | **LibreOffice core, via Collabora Online (CODE 26.04)** running locally |
| PDF viewing | **pdf.js** (Mozilla) — PDFs never reach the office engine |
| PDF export | the office engine's own PDF exporter |
| Desktop shell | **Electron** |
| Integration seam | **WOPI** over loopback (a ~200-line host inside the app) |
| Engine confinement | **bubblewrap** sandbox + Landlock, loopback-only, user's home not visible |
| Safety net | pre-flight file validation, backup-before-save, post-save loss check |
| Tooling / tests | Python (uv, pytest) + Playwright driving the real app |

## Why the LibreOffice core wins

Evidence is in `benchmarks.md`; background in `research.md`.

1. **It handles every required format as a first-class citizen.** OOXML, ODF,
   legacy binary and CSV all open *and save back in the same format*.
   ONLYOFFICE cannot write `.doc`/`.ppt` at all and treats ODF as a
   convert-in/convert-out format (it dropped ODS headers/footers in our run).
2. **It was more reliable on the corpus.** 60/62 files round-tripped vs 52/62;
   zero crashes vs one segfault in ONLYOFFICE's converter on an ordinary
   chart-and-table PPTX.
3. **It fails loudly on damaged files.** It rejected 9/12 malformed inputs;
   ONLYOFFICE's converter accepted 9/12 and in one case silently produced a
   gutted workbook. For "never silently lose content" this matters more than
   any single feature.
4. **Formulas calculate natively**, including a 450k-formula sheet, and large
   CSVs load 4× faster with a tenth of the memory.
5. **It can be embedded without touching engine internals.** Collabora speaks
   WOPI: the app answers three HTTP calls (file info, get bytes, put bytes).
   ONLYOFFICE embedding means either its whole server stack or a
   reverse-engineered serverless layer that upstream does not support.
6. **Licensing is simple.** MPL-2.0: we may ship it unmodified inside a
   differently-licensed app, with notices. ONLYOFFICE is AGPL-3.0 plus
   contested logo/trademark terms (the 2026 Euro-Office dispute) — a legal
   question mark we do not need.
7. **It runs rootless and sandboxed** on this machine today (verified).

## What we give up

- **Some OOXML-only features are dropped on save** (measured): chartsheets
  become normal sheets with a chart; newer "extended" chart types
  (sunburst/treemap/waterfall…) may be dropped; slide animations can be
  lost; images embedded inside comments are lost. ONLYOFFICE keeps
  animations and comment images. *Mitigation:* the app compares the saved
  file with the original after every save and tells the user exactly which
  feature classes shrank, and keeps a backup of the original so nothing is
  unrecoverable.
- **Layout is LibreOffice's, not Word's.** Close, with metric-compatible
  fonts, but complex Word layouts (floating tables, SmartArt) can differ more
  than they would in ONLYOFFICE.
- **Footprint.** ~790 MB engine on disk, ~500 MB RAM idle. ONLYOFFICE's
  converter is lighter (its editor is not).
- **Branding.** The editor UI is Collabora's and says "Collabora Online
  Development Edition"; we keep it as shipped.
- **Windows.** `coolwsd` is Linux-only. See "Windows later" below.

## Why not mix engines per format

Considered: ONLYOFFICE for OOXML, LibreOffice for ODF/legacy. Rejected for
now: two 1 GB engines, two UIs, two security surfaces, AGPL obligations, and
the unsupported embedding path — to recover a short list of features that the
post-save check already flags. PDF *is* split out to pdf.js because that is a
clear win (purpose-built, tiny, sandboxed).

## Why not just install Collabora Office / ONLYOFFICE Desktop

Both exist and are good. Collabora Office (desktop, Nov 2025) is in fact the
same architecture as chosen here. Building our own shell is still justified
by what it adds: one app for office files *and* PDFs, pre-flight validation
of untrusted files, a sandbox that hides the home directory from the engine,
backup-and-verify on every save, and no dependence on Flatpak. If none of
that matters to you, installing Collabora Office is the zero-effort
alternative.

## Desktop shell: Electron

- The Collabora front end is a canvas-heavy web app developed against
  Chromium. Electron ships Chromium, so rendering is identical on every Linux
  distro and on Windows. Tauri on Linux uses the distro's WebKitGTK, whose
  canvas behaviour and version vary — the main source of Tauri-on-Linux bug
  reports.
- Tauri's size advantage (~10 MB vs ~100 MB) is irrelevant next to a 790 MB
  engine.
- The app logic (WOPI host, process supervision, file validation) is
  natural in Node; Tauri would need Rust plus system WebKitGTK dev packages
  (not installable here without root).
- Native Qt/GTK + LibreOfficeKit would mean writing the whole editing UI.

Electron hardening used: `contextIsolation`, `sandbox`, no `nodeIntegration`,
a strict navigation/permission policy, and a preload with a minimal API.

## Windows later

The shell, WOPI host, validation, pdf.js viewer and tests are portable. The
engine is the work item. Options, in order of preference:

1. Bundle `coolwsd` inside WSL2 and talk to it over loopback (least code).
2. Use Collabora's own Windows build of the same core (their desktop app
   proves it exists) behind the same WOPI seam if/when it is packaged for
   embedding.
3. Drive stock LibreOffice for Windows through LibreOfficeKit with a thin
   custom tile front end (most work).

## Risks accepted

- We depend on Collabora's CODE packaging and on `bubblewrap` being present
  (it is on mainstream desktop distros).
- CODE is the "development edition"; a supported build needs a Collabora
  subscription.
- LibreOffice-core CVEs appear regularly; the pinned engine version must be
  bumped (`scripts/fetch-engine.mjs` pins versions and SHA-256 hashes).
