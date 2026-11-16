# Screenshots

Generated from a real session of the app by `app/scripts/screenshots.mjs`
(1400×900 window, light theme, a throwaway profile, copies of files from
`test-files/`):

```bash
cd app && npm run screenshots                # all of them
npm run screenshots -- convert pdf           # only some
LOCALSTUDIO_SHOW=1 npm run screenshots       # watch it happen
```

Re-run it after a visible UI change. The top-level README uses the first four.
If a step times out headless (pdf.js rendering depends on animation frames,
which a headless window does not always deliver), run it again with
`LOCALSTUDIO_SHOW=1`; on failure the script saves what the window showed to
`/tmp/localstudio-screenshots-failure.png`.

| File | What it shows |
|---|---|
| `editor-docx.png` | A Word document open in the editor |
| `convert.png` | The Convert screen after a finished batch that included a lossy conversion |
| `save-report.png` | The yellow banner after a save that dropped content |
| `sandbox-proof.png` | Real output of `node tools/sandbox-proof/run.mjs`, rendered as a terminal |
| `home.png` | Home screen with recent files |
| `markdown.png` | Markdown in split view |
| `pdf.png` | A PDF with a free-text annotation |
