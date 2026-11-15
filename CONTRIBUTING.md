# Contributing to LocalStudio

Thanks for looking. This project's whole point is opening files you do not
trust, so contributions are judged first on whether they keep that true.

## Before you start

- Read `CLAUDE.md`: commands, layout, and the **architecture rules that
  must not be broken** (engine sandbox, WOPI-only file access, sandboxed
  viewer frames given bytes, one save path, no network).
- Read `docs/HANDOFF.md` for the current state, open issues, and how
  planned features (PDF editor, OCR, Windows) are meant to fit.
- Security problems go through `SECURITY.md`, not public issues.
- Engine bugs (a file LibreOffice also renders or saves wrongly) belong
  upstream with Collabora/LibreOffice; we can only pin a fixed build.

## Set up

```bash
git clone <your fork> && cd localstudio
uv sync                              # Python tooling
cd app && npm install
npm run fetch-engine                 # engine (286 MB) + pdf.js, checksum-verified
npm start
```

Linux x86-64 with `bubblewrap`, Node 22, and `uv`. To work only on the
viewers (text, Markdown, HTML, images, PDF) you can skip the engine:
`node scripts/fetch-engine.mjs --pdfjs-only`.

## Tests

```bash
cd app
npm run lint
npx playwright test                              # everything (~7 min, needs the engine)
npx playwright test tests/07-text.spec.mjs       # one suite
cd .. && uv run pytest                           # checks files the e2e run saved; run it after
uv run ruff check tools tests && uv run ruff format --check tools tests
node tools/sandbox-proof/run.mjs                 # canary documents must reach nothing
```

What CI runs: lint, the Python unit tests, and the end-to-end suites that
need no engine (`07`–`11`). **The engine suites (`01`–`06`, `12`–`14`) do
not run in CI** — hosted runners have no engine — so run them yourself for
any change to `src/main/`, the save path, pre-flight checks, conversion,
or IPC, and say so in the pull request.

Expectations:

- A change comes with a test. Saved files are checked byte-for-byte or
  re-opened with an independent library in `tests/`.
- Anything that renders or converts untrusted content gets a hostile
  sample and asserts **zero** requests reach the `trap()` listener.
- If something cannot be tested, say so in the PR and in
  `docs/known-limitations.md`. Do not describe untested behaviour as
  working.

## Style

- JavaScript: no framework, no TypeScript, 2 spaces, double quotes,
  semicolons. CommonJS in `src/main`, ES modules in `src/viewers` and
  tests. Comments explain why.
- Python (tooling and tests only): PEP 8 at 79 columns, type hints,
  docstrings, specific exceptions; `ruff` enforces it.
- User-facing text: plain sentences, say what happened and what to do.

## Dependencies

New runtime dependencies need a reason. Record in `docs/decision.md` what
was considered and why this one (maintenance, licence, size), and add it
to `THIRD-PARTY-NOTICES.md`. Licences must be compatible with shipping
alongside MPL-2.0 code; AGPL/GPL components are not accepted into the
app. Everything must work offline: nothing may be fetched at run time.

## Licence of contributions

LocalStudio's own code is MPL-2.0 (`LICENSE`). By opening a pull request
you agree your contribution is licensed under MPL-2.0. Bundled
third-party components keep their own licences.

## Releases

Maintainers publish **source only**. Do not attach packages that contain
the office engine; see README → "Releases".
