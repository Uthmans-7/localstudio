# Research: engines for a local, offline office app

Date of research: 2026-11-13. Versions and repo health were read live from the
GitHub API and vendor pages on that date; everything else is cited inline.
Where I could only find secondary coverage, it is marked **(secondary)**.

## 1. The shape of the problem

"Open, view and edit DOCX/XLSX/PPTX/ODF/legacy/PDF with MS-Office-like
fidelity, and save without losing anything" is not a parsing problem, it is a
*layout-and-document-model* problem. Each format family is thousands of pages
of spec plus undocumented Office behaviour. Only two open-source code bases
implement enough of it to both render faithfully and write back safely:

- the **ONLYOFFICE** core (`sdkjs` editors + `x2t` converter), and
- the **LibreOffice** core (used directly, via LibreOfficeKit, by Collabora,
  or compiled to WASM by ZetaOffice).

Everything else is either a viewer, a converter, or a data-level library that
drops whatever it does not model. That finding drives the whole decision.

## 2. Options surveyed

### 2.1 ONLYOFFICE (Docs / Desktop Editors / sdkjs + x2t)

| Aspect | Finding |
|---|---|
| Current version | Docs **10.0.0** (2026-10-12), Desktop Editors **10.0.0** (2026-10-13) — GitHub releases API. 10.0 claims ~50 features and 1,000+ fixes [1][2]. |
| Architecture | Editors are JavaScript (`sdkjs`, `web-apps`) drawing to canvas. Files are converted by the C++ tool `x2t` to an internal binary (`Editor.bin`), edited in JS, and converted back. Desktop Editors wraps the same JS editors in CEF. |
| Formats | Native model is OOXML. DOC/XLS/PPT, ODT/ODS/ODP, RTF, CSV, etc. are *converted to OOXML on open*; ODF is not a native editing format and there are no plans to change that [3][4]. PDF viewing/annotation/form editing built in. |
| View fidelity | Generally regarded as the closest open-source match to MS Office layout for OOXML, because the model is OOXML-shaped. Vendor claims "100% compatibility" — marketing, not evidence [5]. |
| Round-trip | Whole file is re-serialised from the editor model (not patched). Features the model knows survive; unknown parts do not. ODF round-trips go ODF→OOXML→ODF and have documented losses (paragraph breaks, table formatting, column widths) [6][7][8]. |
| Formulas | Own JS calc engine, ~all Excel functions; recalculates on open (a 15k-formula workbook reportedly recalculates fully at open and stalls the UI) [9]. |
| Offline | Desktop Editors is fully offline. Docs (server) needs a service stack (node services + DB/queue) — not designed for single-user embedding. |
| Large files | Recurring complaints: 72 MB XLSX crash at ~5 GB RAM, 57 MB/730k-line CSV fails where LibreOffice opens it, slowdowns in 9.0.x [9]. Everything lives in JS heap. |
| Licence | **AGPL-3.0 with extra Section 7 terms**: keep the ONLYOFFICE logo in the UI, and no trademark rights granted. Since April 2026 this is the centre of a live dispute with the *Euro-Office* fork (Nextcloud/IONOS); FSF reportedly says the logo term is not a valid AGPL restriction **(secondary)**; no court ruling [10][11][12]. Practical reading: redistributing a modified/re-branded build is legally contested territory. |
| Maintenance | Very active (pushes within days; 7.1k stars; 1,147 open issues on DocumentServer). |
| Security | CVE-2026-41034 (XLS parsing OOB read, fixed 9.3.0); CVE-2026-110385 (RCE via Document Builder converter XML, fixed 10.0.0); older CVE-2020-11535 (x2t parameter injection from a crafted DOCX) [13]. |

**Embedding routes for our own app**

1. *Run the Document Server locally.* Heavy (node services, database, message
   queue inside the official image), server-shaped, ~4 GB image.
2. *Serverless: sdkjs/web-apps + `x2t` compiled to WASM.* This is what
   CryptPad does in production (they rebuilt x2t to WASM, replaced all server
   components, and maintain forks of `sdkjs`/`web-apps`) [14][15]. Community
   projects reuse it: `ranuts/document` (2k stars, AGPL, v0.0.9, 2026-11),
   `InledGroup/office`, `sweetwisdom/onlyoffice-web-local` [16].
   `cryptpad/onlyoffice-x2t-wasm` latest is **v9.3.2+4** (2026-11-03) — one
   major behind upstream. This route depends on editor internals that
   upstream does not treat as a public API.

### 2.2 LibreOffice

| Aspect | Finding |
|---|---|
| Current version | **26.8** (Aug 2026), 26.8.1 (2 Oct 2026, ~40 fixes focused on OOXML); 26.2 line EOL 30 Nov 2026 [17][18]. |
| Architecture | C++ core with its own (ODF-shaped) document model; import/export filters per format. `LibreOfficeKit` (LOK) exposes tiled rendering + editing to embedders. Headless mode converts anything to anything. |
| Formats | Widest of any option: ODF native; OOXML, legacy binary DOC/XLS/PPT (best-in-class for legacy), RTF, CSV, many obscure formats; PDF import (as drawing) and high-quality PDF export. |
| View fidelity | Good, but layout differs from Word in known areas (floating tables, SmartArt rendered from fallback, some chart styling). 26.2 notes list DOCX floating-table, chart-style round-trip and PPTX geometry fixes — i.e. these are still moving targets [18][19]. |
| Round-trip | OOXML is imported into the ODF-shaped model and re-exported. Long-standing meta-bugs track losses: SmartArt (tdf#106547, 72 dependent bugs), OOXML charts (tdf#75057), "DOCX that Word can't open" (tdf#104528) [20]. ODF and legacy binary round-trip is the strongest available. |
| Formulas | Mature Calc engine, full recalculation, very large function set, handles big sheets better than JS engines. |
| Offline | Fully. |
| Large files | Native code; opens the 57 MB CSV that ONLYOFFICE could not [9]. |
| Licence | **MPL-2.0** (plus LGPLv3+/others for components). No UI-branding condition. "LibreOffice" is a TDF trademark — an embedding app must not present itself as LibreOffice. |
| Maintenance | Very active (daily commits), time-based releases every 6 months. |
| Security | Steady stream of memory-safety and macro/link CVEs, patched quickly: Oct 2026 Calc remote JDBC driver load (CVE-2026-63277) and a batch CVE-2026-63272…63279; CVE-2026-8358 heap overflow; CVE-2026-6040 UAF [21]. The parsing surface is large; sandboxing the engine process matters. |

### 2.3 Collabora Online / Collabora Office (LibreOffice core + web UI)

| Aspect | Finding |
|---|---|
| What it is | `coolwsd` (C++ server) spawns sandboxed LibreOfficeKit "kit" processes per document and streams rendered **tiles** to a JS/canvas front end. Storage is abstracted through **WOPI** (three HTTP calls: CheckFileInfo, GetFile, PutFile). |
| Current version | CODE 26.04 line (2026) [22]. New **Collabora Office** desktop app (Nov 2025) ships exactly this stack offline in a native webview on Linux/Windows/macOS; latest desktop build found: 25.04.9.2 (Mar 2026). Described at launch as "not yet enterprise supported"; Linux distribution is Flatpak [23][24]. |
| Why it matters | It is an existence proof that "LibreOffice core + web UI inside a desktop shell, fully offline" works, with a clean integration seam (WOPI) that needs no patching of the engine. |
| Fidelity/round-trip | Same core as LibreOffice ⇒ same strengths (ODF, legacy, big files) and same OOXML caveats. Saves in the *original* format through the same filters. |
| Performance | Server-side native rendering; browser only paints tiles, so memory in the UI process stays small. Complaints concern typing latency in remote deployments (irrelevant on localhost) and load-time limits on 100 MB+ files (configurable) [9]. |
| Licence | **MPL-2.0**. CODE builds carry Collabora branding ("Collabora Online Development Edition"). Historical 20-connection/10-document cap: sources conflict on whether it still exists (a Collabora forum reply says "no limits on CODE", an Aug 2026 guide still lists it) [25] — to be verified empirically in the prototype. |
| Running unprivileged | `coolwsd` normally uses capabilities/chroot jails; it can run without (`security.capabilities=false`, `mount_jail_tree=false`), logging that this is less secure [26]. Newer builds use unprivileged user namespaces when the OS allows. |
| Maintenance | Very active (pushed 2026-11-12; 3.4k stars). |

### 2.4 LibreOffice in the browser via WASM (ZetaOffice / ZetaJS, LOWA)

- allotropia's ZetaOffice compiles LibreOffice to WebAssembly; `zetajs` (MIT)
  wraps the UNO API for JS [27].
- 2024–2025 talks: ~32 MB wasm + ~15 MB data (compressed), requires
  SharedArrayBuffer/COOP-COEP, UI is LibreOffice's Qt VCL drawn to a canvas,
  described by its own developers at FOSDEM 2025 as "still highly
  experimental" [27].
- `allotropia/zetajs` last push 2026-04-01 (7 months quiet) — weaker
  maintenance signal than every other candidate.
- Verdict: interesting sandbox story (the engine is confined by the WASM VM),
  but slower than native, memory-capped (wasm32 4 GB), and experimental. Not a
  base for a "solid working product" today.

### 2.5 Convert-then-display

Pipeline: headless LibreOffice (or x2t) converts to PDF/HTML/images; app shows
that. Excellent *view* fidelity (it is the engine's own layout) and trivially
safe (original file untouched). But there is **no editing**, so it fails the
core requirement. Useful only as a component: PDF export and thumbnailing.

### 2.6 Pure parsing/rendering libraries

| Library | Role | Why it is not enough |
|---|---|---|
| docx-preview / docxjs (Apache-2.0, 2.1k stars, active) | DOCX → HTML viewer | Read-only; pagination/fields approximate; not Word layout [28]. |
| mammoth | DOCX → semantic HTML | One-way, intentionally discards layout [28]. |
| SheetJS CE (Apache-2.0; GitHub mirror last push 2024-04, development moved to git.sheetjs.com) | XLSX/XLS/ODS data I/O | Data-level. Charts/images/styles dropped on write in CE ("Charts in file breaks roundtrip", issue #111) [29]. |
| ExcelJS (MIT) | XLSX read/write | Snyk rates it inactive; no charts/pivots round-trip [30]. |
| HyperFormula (GPLv3 or commercial) | Formula engine only | No file fidelity; licence is GPL/commercial [30]. |
| Univer (Apache-2.0 core, 23k stars, very active) | Sheets/Docs/Slides framework | **XLSX import/export, print, pivot are closed "Pro" features** via a server component and licence key [31]. Open core cannot open our files. |
| python-docx / openpyxl / python-pptx | Programmatic authoring | Not renderers. openpyxl drops charts it cannot model, pivot caches, and anything unknown on save; python-docx keeps unknown XML but has no layout. Good for *test tooling*, not for the product. |
| pdf.js (Apache-2.0, **6.5.438**, 2026-11-01, 54k stars) | PDF viewing + annotation | The right tool for PDF: Mozilla-maintained, sandboxed JS, built-in annotation editor (text, ink, highlight, stamp) and `saveDocument()` [32]. |

A custom editor on top of these would mean re-implementing Word/Excel layout
and a lossless writer — the multi-decade effort the two big engines represent.
The only fidelity-safe trick available at this level is *patch-in-place*
(modify only the XML you understand, copy every other part byte-for-byte),
which works for narrow edits (cell values, text runs) but not for a general
editor.

### 2.7 Other full suites considered and dropped

- **Euro-Office** (AGPL fork of ONLYOFFICE 9.3.1, 1.0 on 2026-06-09, 1.9k
  stars): same engine, removes the logo terms, legally contested, young
  [11][12]. No technical advantage for us.
- **Apache OpenOffice**: effectively unmaintained; critical unpatched CVE
  (CVE-2026-59265) [21]. Excluded.
- **WPS, SoftMaker, MS Office Online**: proprietary and/or cloud. Excluded.
- **Calligra, AbiWord, Gnumeric**: weak OOXML fidelity; not competitive.

## 3. Desktop shell

| Shell | Notes |
|---|---|
| **Electron 45.3.1** (2026-11-12, MIT) | Bundles Chromium ⇒ identical rendering on Linux and Windows. Both candidate engines' front ends are developed and tested against Chromium. Cost: ~100 MB. |
| **Tauri 2.x** (3.0 in alpha, Apache/MIT) | Small, Rust. On Linux it uses the distro's **WebKitGTK**, whose version and canvas/OffscreenCanvas behaviour vary by distro; multiple reports of Linux-specific rendering/crash issues **(secondary)**; heavy canvas apps are advised to test per distro [33]. Needs a Rust toolchain and system WebKitGTK dev packages (neither present here, no sudo). |
| Native Qt/GTK + LibreOfficeKit | Best integration, but means writing the entire editing UI (toolbars, dialogs, sidebars) ourselves, per platform. |
| CEF directly | What ONLYOFFICE Desktop does; all the cost of Electron without its tooling. |

Both serious engines are canvas-heavy web front ends, which is precisely where
WebKitGTK variance bites. The engine itself is 400 MB–1 GB, so Electron's
size overhead is noise.

## 4. Known failure modes to design against

1. **Silent loss on save** — both engines re-serialise. Mitigation: verify
   after save, keep a backup of the original, warn when a file contains
   feature classes the benchmark shows the engine drops.
2. **Font substitution shifts layout** — Calibri/Cambria/Arial/Times/Courier
   are not on Linux. Carlito, Caladea and Liberation are metric-compatible
   replacements (SIL OFL); they must be bundled and mapped.
3. **Hostile files** — zip bombs, XXE/entity expansion, path-traversal entry
   names, parser memory corruption (see CVE lists). Mitigation: pre-flight
   validation outside the engine, engine in a separate unprivileged process,
   no network access for the engine, macros disabled.
4. **Huge spreadsheets** — JS-heap engines fall over first.
5. **Legacy binary formats** — conversion to OOXML/ODF is one-way in
   practice; saving back to DOC/XLS/PPT is lossy in every engine.

## 5. Shortlist for prototyping

1. **ONLYOFFICE core** (x2t + sdkjs) — best expected OOXML fidelity.
2. **LibreOffice core via Collabora Online** — best expected ODF/legacy/large
   file behaviour, clean WOPI seam, permissive licence.

PDF is handled by **pdf.js** in either case (purpose-built, sandboxed, keeps
PDFs out of the office engine's parser).

## Sources

1. https://helpcenter.onlyoffice.com/docs/docs-changelog.aspx
2. https://phoronix.com/news/ONLYOFFICE-10.0 ; https://ubuntuhandbook.org/index.php/2026/05/onlyoffice-desktop-editors-9-4-0-new-presentation-themes/
3. https://onlyoffice.com/blog/2026/07/16-questions-answered-faq
4. https://community.onlyoffice.com/t/make-the-open-document-format-odf-a-first-level-citizen-in-onlyoffice/18930
5. https://www.onlyoffice.com/amp/best-libreoffice-alternative.aspx ; https://itsfoss.com/libreoffice-vs-onlyoffice/ ; https://www.techrepublic.com/article/news-libreoffice-vs-onlyoffice-business/
6. https://forum.onlyoffice.com/t/odt-paragraph-do-not-add-line-does-not-survive-a-save-and-reopen/9954
7. https://forum.onlyoffice.com/t/the-libreoffice-format-is-not-maintained-after-editing-with-onlyoffice/238
8. https://forum.onlyoffice.com/t/line-breaks-and-formatting-in-ods-is-not-showing-up/6226
9. https://community.onlyoffice.com/t/spreadsheet-crashes-with-large-number-of-rows/16135 ; https://community.onlyoffice.com/t/bug-large-csv-files-have-problems-importing/17207 ; https://community.onlyoffice.com/t/severe-slowdown-when-working-with-xlsx-files-in-version-9-0-x-compared-to-latest-8-x/16754 ; https://community.onlyoffice.com/t/spreadsheet-performance/17814 ; https://forum.collaboraonline.com/t/error-loading-140mb-xlsx-file/398
10. https://community.onlyoffice.com/t/onlyoffice-flags-license-violations-in-euro-office-project-by-nextcloud-and-ionos/19044
11. https://ie-forum.nl/artikelen/the-logo-trap-onlyoffice-s-agplv3-gambit-and-what-it-means-for-free-and-open-source-compliance ; https://linuxiac.com/fsf-says-onlyoffice-cannot-use-agpl-to-restrict-forks/ ; https://heise.de/-11241334
12. https://alternativeto.net/news/2026/4/onlyoffice-ends-its-partnership-with-nextcloud-over-new-unauthorized-euro-office-fork/ ; https://blog.elest.io/euro-office-vs-onlyoffice-the-fork-thats-splitting-the-self-hosted-office-world/
13. https://nvd.nist.gov/vuln/detail/CVE-2026-41034 ; https://app.opencve.io/cve/CVE-2026-110385 ; https://cve.akaoma.com/cve-2020-11535
14. https://forum.cryptpad.org/d/232-onlyoffice-concerns-vendor-makes-shady-moves
15. https://github.com/cryptpad/onlyoffice-x2t-wasm ; https://github.com/cryptpad/cryptpad/releases/tag/4.12.0
16. https://github.com/ranuts/document ; https://github.com/InledGroup/office ; https://awesome.ecosyste.ms/projects/github.com%2Fsweetwisdom%2Fonlyoffice-web-local
17. https://phoronix.com/news/LibreOffice-26.8 ; https://www.libreoffice.org/release-notes/
18. https://www.collaboraonline.com/blog/collabora-productivity-contributions-in-libreoffice-26-2/ ; https://linuxiac.com/libreoffice-26-2-released-with-faster-performance/
19. https://www.omgubuntu.co.uk/2026/02/libreoffice-26-2-new-features
20. https://www.libreoffice.org/bugzilla/showdependencytree.cgi?id=106547 ; https://www.libreoffice.org/bugzilla/showdependencytree.cgi?id=75057 ; https://lists.freedesktop.org/archives/libreoffice-bugs/2017-December/065278.html
21. https://www.libreoffice.org/security/ ; https://www.esecurityplanet.com/news/news-libreoffice-openoffice-spreadsheet-code-execution/ ; https://linuxsecurity.com/advisories/ubuntu/ubuntu-8868-1-libreoffice ; https://vuldb.com/vuln/370937
22. https://itsfoss.com/news/collabora-code-26-04.md
23. https://www.collaboraonline.com/blog/collabora-online-now-available-on-desktop/ ; https://www.collaboraonline.com/blog/press-release-bringing-collabora-online-to-the-desktop/
24. https://itsfoss.com/news/collabora-launches-desktop-office-suite/ ; https://heise.de/-11093278 ; https://flathub.org/ar/apps/com.collaboraoffice.Office
25. https://help.nextcloud.com/t/collabora-document-limitation-by-purpose-10docs-20connections/4425 ; https://www.ssdnodes.com/learn/onlyoffice-vs-collabora-self-hosted
26. https://forum.collaboraonline.com/t/is-security-capabilities-option-going-away/3978 ; https://forum.collaboraonline.com/t/mount-jail-self-test-fails-inside-docker-because-collabora-runs-the-test-as-uid-65534-without-capabilities-forces-fallback-mode/4263
27. https://blog.allotropia.de/2024/11/08/announcing-zetaoffice-a-new-libreoffice-technology-product-for-web-mobile-desktop/ ; https://npmjs.com/package/zetajs ; https://fosdem.org/2025/events/attachments/fosdem-2025-5169-lowa-in-need-of-a-vcl-plug/slides/236790/FOSDEM25_mjUvdiJ.pdf
28. https://github.com/VolodymyrBaydalka/docxjs ; https://macmyths.com/how-to-preview-docx-files-in-javascript/
29. https://git.sheetjs.com/sheetjs/sheetjs/issues/111
30. https://snyk.io/advisor/npm-package/exceljs ; https://hyperformula.handsontable.com/guide/licensing.html
31. https://github.com/dream-num/univer ; https://docs.univer.ai/guides/sheets/features/import-export
32. https://github.com/mozilla/pdf.js ; https://www.nutrient.io/blog/pdfjs-annotation-editor-layer/
33. https://blog.openreplay.com/comparing-electron-tauri-desktop-applications/ ; https://dev.to/vorillaz/tauri-vs-electron-a-technical-comparison-5f37 ; https://tech-insider.org/tauri-vs-electron-2026/

Repo health figures (stars, last push, licence, latest release) were read from
`api.github.com/repos/<owner>/<repo>` and `/releases/latest` on 2026-11-13.
