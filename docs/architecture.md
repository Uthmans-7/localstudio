# Architecture

```
┌──────────────────────────── Electron ─────────────────────────────┐
│ main process (Node)                                               │
│   main.js       window, menus, IPC, lifecycle, network lockdown   │
│   engine.js     starts/stops the sandboxed engine, TCP⇄socket     │
│   server.js     uiServer (TCP loopback) + wopiServer (Unix sock)  │
│   inspector.js  → worker.js → inspect.js  (validate, fingerprint) │
│                                                                   │
│ renderer (sandboxed, no Node)                                     │
│   shell page  http://127.0.0.1:<ui>/app/index.html                │
│     tabs · home/recents · save / save as / export                 │
│     ├─ <iframe> office editor   http://127.0.0.1:<engine>/…       │
│     └─ <iframe sandbox> PDF / text / Markdown / image viewers     │
│          http://127.0.0.1:<ui>/pdfjs/… and /viewers/…             │
│          (opaque origin; given bytes, never a path or URL)        │
└────────────┬──────────────────────────────────┬───────────────────┘
             │ cool.sock (Unix)                 │ wopi.sock (Unix)
┌────────────┴──────── bubblewrap sandbox ──────┴───────────────────┐
│ own user / PID / IPC / UTS / NETWORK namespaces, loopback only    │
│ /usr read-only · engine read-only · one writable state dir        │
│ no /home                                                          │
│   sandbox/init.js   two byte relays (socket ⇄ private loopback)   │
│   coolwsd           Collabora Online server                       │
│     └─ kit processes (LibreOffice core), one per document,        │
│        each confined by Landlock                                  │
└───────────────────────────────────────────────────────────────────┘
```

## Components

| Path | Responsibility |
|---|---|
| `app/src/main/main.js` | App lifecycle, single window, menu and shortcuts, IPC handlers, recent files, save-as dialogs, session hardening, engine crash/restart, injects a load-failure watchdog into editor frames |
| `app/src/main/engine.js` | Builds the bubblewrap command line, prepares the engine's system template on first run, waits for readiness, proxies a loopback TCP port to the engine's Unix socket, exposes `convert()` |
| `app/src/sandbox/init.js` | Runs inside the sandbox: relays `cool.sock → 127.0.0.1:9980` and `127.0.0.1:9981 → wopi.sock`, then runs `coolwsd` |
| `app/src/main/server.js` | `uiServer`: static shell UI, pdf.js, token-protected PDF bytes. `wopiServer`: CheckFileInfo / GetFile / PutFile / PutRelativeFile; backups, atomic writes, post-save verification |
| `app/src/main/inspect.js` | Pre-flight validation (magic numbers, ZIP directory limits, traversal names, zip-bomb ratios, DTD/entity scan) and feature fingerprints; pure functions, no Electron |
| `app/src/main/inspector.js`, `worker.js` | Run `inspect.js` on a worker thread with a timeout and memory cap |
| `app/src/viewers/` | Sources of the built-in viewers, bundled by esbuild: `pdf-host.js` (adapts the stock pdf.js viewer to the sandbox and the message channel), `text.js` (CodeMirror editor), `markdown.js` (preview), `large-find.js`, `validate.js`, `encoding.js`, `image.js`, `common.js` (messaging) |
| `app/src/renderer/viewers/` | Viewer pages and stylesheet; `dist/` holds the built bundles and their licence texts |
| `app/scripts/build-viewers.mjs` | Bundles the viewers and collects third-party licence texts |
| `app/src/main/convert.js` | Conversion backend: pre-flights inputs, lists possible targets and the facts behind lossy warnings, runs engine conversions, validates and writes outputs into approved folders |
| `app/src/renderer/convert.js` | Convert screen: file list, targets, lossy-conversion confirmation, sequencing of jobs, progress |
| `app/src/viewers/convert.js` | Sandboxed conversion worker: images, images to PDF, PDF merge/split/reorder, Markdown to HTML, PDF pages to PNG |
| `app/src/preload/preload.js` | The only bridge to the shell page: a dozen explicit IPC calls |
| `app/src/renderer/` | Shell UI (`index.html`, `app.js`, `styles.css`), licences page |
| `app/scripts/fetch-engine.mjs` | Downloads the engine `.deb`s and pdf.js, verifies SHA-256 against `engine.lock.json`, unpacks without root |
| `app/scripts/run.mjs` | Development launcher; detects whether Chromium's sandbox can start |
| `tools/` | Python: corpus generator, package fingerprinting, engine benchmark harness |
| `app/tests/`, `tests/` | Playwright end-to-end tests; pytest verification of saved outputs |

## Flows

**Open.** Shell → `open-path` → worker validates the file (rejects, or returns
kind, content-verified extension, warnings, baseline fingerprint) → file is
registered with a random id and a 256-bit token. PDF, text, Markdown and
images: a sandboxed viewer frame that is handed the bytes (below). Office: iframe to the editor with
`WOPISrc=http://127.0.0.1:9981/wopi/files/<id>`; the engine fetches the bytes
from the WOPI host through the relay. The engine never learns the path.

**Open (PDF, text, Markdown, image).** The worker additionally detects encoding,
byte-order mark and line endings (text) or reads format and dimensions from
the header (images). The shell creates a sandboxed frame for the viewer
page; when the page says it is ready, the shell fetches the bytes from its
own origin (`/file/<id>?t=<token>`) and transfers them into the frame with
`postMessage`. The viewer never has a URL for the file and never touches the
network. No office engine is involved.

**Edit.** Entirely inside the editor iframe: the kit process holds the
document and renders tiles; the browser paints them and sends input over a
WebSocket (through the TCP⇄socket proxy). The shell listens to the editor's
`postMessage` events for load status and modified state.

**Save.** Shell posts `Action_Save` → engine exports in the file's own format
→ WOPI `PutFile`. The host (1) ignores autosave and save-on-close writes,
(2) refuses if the file changed on disk, (3) copies the current file to the
backups folder (once per session per file), (4) writes atomically (temp file,
fsync, rename), (5) fingerprints the new bytes on the worker and sends
`file-saved` with any feature classes that shrank. The shell shows a toast or
a warning banner with a link to the backup.

**Save (PDF, text, Markdown).** Shell asks the frame for its content → frame
returns bytes in the file's original encoding and line endings, plus any
syntax problems → shell asks the user if there are problems → IPC
`save-file` → `LocalServer.saveBytes()` → the same `commit()` used above:
refuse if the file's modification time differs from when it was read (the
shell then asks, and may retry with `force`), back up, write atomically,
verify. Verification for text re-inspects the written bytes and reports a
changed encoding or line-ending style.

**Save As / Export PDF.** Main shows the save dialog and records the target
on the file entry → shell posts `Action_SaveAs` with the new file name → the
engine converts and calls WOPI `PutRelativeFile` → host writes to the
recorded target. For a same-family format the shell then swaps the tab to the
new file; for PDF the document stays open.

**Convert.** The Convert screen asks the main process to *plan* each input:
the same pre-flight as Open, plus the list of targets and facts such as
sheet count or transparency. Jobs then run one at a time by one of three
routes. *Engine:* main reads the input, calls the engine's converter over
its Unix socket, validates the result and writes it. *Worker frame:* the
shell fetches the input bytes from its own origin and posts them to a
hidden sandboxed frame, which posts result bytes back; the shell hands them
to main to validate and write. *Mixed:* slides go engine → PDF → worker →
PNGs; Markdown goes worker → HTML → engine. `Converter.write()` is the only
place a converted file is created: the folder must have been chosen by the
user, the name must be a plain file name with an allowed extension, the
bytes must pass the checker for that extension, and an existing file is
never replaced.

**Failure handling.** A file the engine cannot load sets `map._fatal` inside
the editor; the injected watchdog relays this so the tab shows an error and
the file is untouched. If the engine process dies, the main process restarts
it and the shell reloads office tabs. PDFs do not depend on the engine.

## Trust boundaries

| Boundary | Enforced by |
|---|---|
| Untrusted file → engine | Pre-flight validation in a worker thread; engine in bubblewrap with no network and no home directory; Landlock per document; macros disabled |
| Engine → user files | Only via WOPI on a `0600` Unix socket, only registered files, token checked in constant time |
| Text / Markdown / image frame → app | `sandbox="allow-scripts"` and a `sandbox` CSP directive give the frame an opaque origin: no access to the shell page, the bridge, or storage. CSP `default-src 'none'`: no network, no inline script, no eval, no frames, no forms. Messages are matched to the frame by window identity |
| Office editor frame → app | Different origin from the shell; no preload API |
| pdf.js frame → app | Same sandbox as the other viewers. Its CSP additionally lets it load pdf.js's own library files from `/pdfjs/` (scripts, fonts, character maps) and nothing else. Embedded JavaScript and links are disabled |
| Conversion worker frame → app | Same sandbox and message-only channel as the viewers; it receives bytes and returns bytes, never a path. Its CSP additionally allows pdf.js's library files for rasterising slides |
| Convert screen → disk | Only through `Converter.write()`: user-approved folder, validated name and content, no overwrite |
| App → network | `webRequest` cancels every request that is not to the two loopback origins; popups and foreign navigations denied; CSP on the shell page |
| Engine supply chain | Versions and SHA-256 hashes pinned in `app/engine.lock.json` |

## State on disk

`~/.config/LocalStudio/` (or `$LOCALSTUDIO_USER_DATA`): `recent.json`,
`ports.json` (stable loopback ports so web storage persists), `backups/`,
`engine/` (system template, jails, cache, sockets — the sandbox's only
writable directory).

## Design choices worth knowing

- **Why two servers.** WOPI must be reachable only by the engine, so it is a
  Unix socket bound into the sandbox; the UI needs an HTTP origin for the
  renderer, so it is loopback TCP. They share no routes.
- **Why relays instead of sharing the network.** A private network namespace
  makes "offline" a kernel guarantee for the component that parses hostile
  files, at the cost of ~80 lines of relay code.
- **Why `security.capabilities=false`.** Inside an unprivileged sandbox the
  engine's preferred jail mechanisms cannot work; asking for Landlock
  directly avoids a ~20 s stall on the second document after start.
- **Why the viewers get bytes instead of a URL.** A frame with no network
  permission at all is easier to reason about than one allowed to fetch
  "just its file", and it removes any need for cross-origin exceptions.
- **Why one `commit()`.** Every write to a user's file — from the engine or
  from a built-in editor — passes through the same four steps, so the save
  guarantees cannot drift apart.
- **Why the engine is unmodified.** All integration uses public surfaces
  (WOPI, the postMessage API, command-line configuration), so upgrading is a
  change to `engine.lock.json`.
