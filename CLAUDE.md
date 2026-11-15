# LocalStudio — working notes for AI assistants and contributors

LocalStudio is an offline desktop app (Electron, Linux x86-64) that opens,
edits, saves and converts office documents, PDFs, text/Markdown/HTML and
images **without trusting them**. Read `docs/HANDOFF.md` for current state
and next steps, `docs/architecture.md` for how the pieces fit.

## Run, test, build

```bash
cd app
npm install               # once
npm run fetch-engine      # once: downloads + SHA-256-verifies the engine and pdf.js
npm start                 # builds viewer bundles, then launches (add a file path to open it)
npm run lint              # node --check on main/preload/renderer/sandbox scripts
npx playwright test       # full end-to-end suite, headless (~6 min); rebuilds viewers first
npx playwright test tests/07-text.spec.mjs -g "CRLF"   # one file / one test
cd .. && uv run pytest    # verifies files the e2e run saved into test-out/; run AFTER playwright
uv run ruff check tools tests && uv run ruff format tools tests
uv run python tools/make_corpus.py      # regenerate synthetic corpus (then: git checkout -- test-files/generated)
uv run python tools/check_engine_updates.py   # is the pinned engine still the newest?
cd app && npm run dist    # .deb in app/dist/
```

- `LOCALSTUDIO_SHOW=1 npx playwright test …` shows the window.
- `LOCALSTUDIO_ENGINE_LOG=information npm start` prints verbose engine logs.
- No `sudo` is available in the usual dev environment. Installing the `.deb`
  or enabling the Chromium SUID sandbox must be done by the human.
- On Ubuntu 24.04+ an unpackaged Electron cannot start Chromium's sandbox;
  `scripts/run.mjs` and the tests add `--no-sandbox` automatically. This is
  expected in development; do not "fix" it by weakening anything else.

## Layout

```
app/src/main/       main process: main.js (window, IPC), engine.js (bubblewrap + coolwsd),
                    server.js (UI server + WOPI host + the one save path),
                    inspect.js (pre-flight + fingerprints), inspector.js/worker.js,
                    convert.js (conversion backend)
app/src/preload/    the only bridge to the shell page
app/src/renderer/   shell UI (app.js, convert.js, index.html, styles.css); viewers/*.html + dist/
app/src/viewers/    sources of sandboxed viewer pages, bundled by scripts/build-viewers.mjs
app/src/sandbox/    init.js — runs INSIDE bubblewrap, relays sockets, starts the engine
app/tests/          Playwright specs 01–NN + helpers.mjs
tools/              Python: corpus generator, fingerprint, benchmark, update check, sandbox proof kit
tests/              pytest: independent verification of saved/converted outputs
test-files/         corpus: real/ generated/ text/ images/ malformed/
docs/               research, decision, benchmarks, architecture, known-limitations,
                    security-status, HANDOFF
```

## Architecture rules that must not be broken

These are the product. A change that violates one is a regression even if
every test passes; add a test when you touch them.

1. **The office engine stays in its sandbox.** It runs only via
   `engine.js` inside bubblewrap with `--unshare-net`, `--clearenv`,
   read-only `/usr` and engine, no `/home`, one writable state directory.
   Never give it a host path, a network, or a second writable mount. Never
   patch the engine; integrate through its public surfaces only (WOPI,
   postMessage API, command-line options).
2. **WOPI is the engine's only route to user files.** The WOPI host is a
   `0600` Unix socket bound into the sandbox; it serves only registered
   files, checks a per-document token in constant time, and never reveals
   a path. Do not add file access for the engine anywhere else.
3. **Every viewer frame is sandboxed.** PDF, text, Markdown, HTML, images
   and the conversion worker run in `<iframe sandbox="allow-scripts">`
   (opaque origin) with a `default-src 'none'` CSP that also carries
   `sandbox allow-scripts`. They are given **bytes**, never a path or a
   URL to the file. Do not add `allow-same-origin`, do not relax the CSP
   beyond a frame's own static files, do not expose the bridge to frames.
   The office editor frame is cross-origin by construction (engine port).
4. **Frames talk to the shell only through the message protocol**
   (`init`, `get-content`, `saved`, `command` / `ready`, `loaded`,
   `failed`, `dirty`, `content`, `request`, plus `job`/`result`/`progress`
   for the conversion worker). A frame may *ask* (`request`); the shell
   decides. New capabilities are new narrow requests answered with bytes,
   never general file or network access.
5. **One save path.** Every write to a user's file goes through
   `LocalServer.commit()`: refuse if the file changed on disk (unless the
   user confirmed), back up once per session, write atomically (temp file,
   fsync, rename), then verify. Engine autosave and save-on-close are
   acknowledged but discarded: nothing is written until the user saves.
6. **Conversions never modify inputs and never overwrite.** Outputs are
   created only by `Converter.write()`: user-approved folder, plain file
   name with an allowed extension, bytes re-validated by `inspect.js`,
   numbered name if the file exists.
7. **Pre-flight before anything parses a file.** `inspect.js` runs in a
   worker thread on every opened or converted input and on every output.
   It must never parse XML or expand archives without the size caps.
8. **Nothing in the app talks to the network.** `main.js` cancels every
   request that is not to the app's two loopback origins; the engine has
   no network namespace route. `fetch-engine` is the only network user and
   verifies SHA-256 against `engine.lock.json`.
9. **The shell page is trusted, minimal, and CSP-locked** (`script-src
   'self'`, no eval, no inline). IPC handlers accept calls only from the
   shell's main frame. Keep the preload API explicit; no generic
   "read file"/"write file" calls.
10. **Third-party components are unmodified and keep their branding and
    licences.** Do not strip Collabora branding, do not publish binaries
    that bundle the engine (see README "Releases").

## Conventions

- **JavaScript:** CommonJS in `src/main`, `src/preload`, `src/sandbox`,
  classic scripts in `src/renderer`, ES modules in `src/viewers` and
  tests. No framework, no TypeScript, no build step except the viewer
  bundles. 2-space indent, double quotes, semicolons, comments explain
  *why*. User-facing errors are plain sentences; internal errors are not
  shown raw.
- **Python:** strict PEP 8 at 79 columns, full type hints, docstrings,
  specific exceptions (`ruff` config in `pyproject.toml`). Python is for
  tooling and tests only; nothing at runtime.
- **Tests come with the change.** End-to-end tests drive the real app
  through `window.lsTest` (only present with `LOCALSTUDIO_TEST=1`) and
  through real clicks where the UI matters. Hostile-input tests use the
  `trap()` listener and assert **zero** hits. Byte-exact assertions for
  anything saved.
- **Docs are part of the change:** `known-limitations.md` for anything a
  user could trip over, `decision.md` for any new dependency or design
  choice (with alternatives and licence), `THIRD-PARTY-NOTICES.md` for
  anything bundled.
- **Honesty rule:** never describe something as verified, isolated or
  lossless unless a test shows it. State what was not tested.
- Commits: one topic each, imperative subject, body says what and why,
  ending with a `Co-Authored-By:` line when an AI assistant wrote it.

## Gotchas that cost time before

- Engine state directory must have a short path (Unix socket limit, 108).
- Ubuntu restricts unprivileged user namespaces: bubblewrap works (it has
  an AppArmor profile), nested namespaces inside it do not. Hence
  `security.capabilities=false` (Landlock directly). Without it the second
  document after start stalls ~20 s.
- Playwright's `frame.evaluate` bypasses CSP `eval` checks; test CSP with
  page-originated code (`setTimeout("…")`, injected `<script>`).
- The first viewer frame of a session needs a moment before mouse input is
  routed into it; use `viewerFrame()` from `tests/helpers.mjs`.
- A worker failure restarts the Playwright worker (new app, new temp dir):
  tests must not depend on state from earlier tests.
- pdf.js in an opaque origin: no web worker (module workers cannot start
  from a blob; the worker script uses `import.meta`), `localStorage` is
  replaced in memory, hidden frames must render with `intent: "print"`,
  and the frame gets its size late (wait for non-zero size).
- The office editor opens CSV/TXT read-only by engine policy and reports a
  failed load only inside its frame; `main.js` injects a small watchdog.
- `tools/make_corpus.py` rewrites office samples with different bytes each
  run; restore them (`git checkout -- test-files/generated`) before
  committing unless you changed them on purpose.
- Running `npx playwright test` is enough: `tests/global-setup.mjs`
  rebuilds the viewer bundles. A stale bundle is the usual cause of
  "function is not defined" in a viewer test.
- Scratch files of an interrupted session may be gone; never rely on them.
