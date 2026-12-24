# Build custom Previews

## Hook contract

- **Declaration**: set `buildPreviews` in `STUDIO.md` frontmatter to a shell command for a bundled script, such as `buildPreviews: node scripts/build-previews.mjs`. Put compilation and preview checks in the hook. Use `## Workflow` and skill prompts to guide the creation of source assets and their Preview markup.
- **Execution**: `akb task validate <id>` runs the command from the Studio root before checking the card. It sets `AKB_TASK_ID` (numeric card ID), `AKB_CARD_FILE` (card path), `AKB_ASSET_DIR` (task Asset folder), `AKB_PROJECT_DIR` (project root, read-only), and `AKB_STUDIO_DIR` (Studio root).
- **Failure and retries**: check source assets and their dependencies. A nonzero exit blocks validation. Report an actionable error on stderr and make repeat builds safe without changing source files.
- **File access**: read only from `AKB_STUDIO_DIR`, `AKB_CARD_FILE`, `AKB_ASSET_DIR`, and `AKB_PROJECT_DIR` (for validating `project:<rel-path>` references, emitted verbatim in HTML `src`/`href`/`poster` attributes for Runner gateway rewriting). Write outputs only in `AKB_ASSET_DIR`. The hook may initialize a Runner-local cache of pinned tools and cache results by input fingerprint. Run preview checks offline without external environment variables or credentials.

## Custom Preview Frames

Check `$WILDCRANE_DOCS_DIR/components/index.md` first; add a custom HTML frame only when no built-in format or `frame` fits. Cover both authoring the frame and teaching the Studio's task agents how to use it:

- **Author the frame in the Studio**: place the reusable HTML viewer (and any `buildPreviews` compiler script) in the Studio folder, following `$WILDCRANE_DOCS_DIR/preview-frames.md` for the Preview Frame SDK and `$WILDCRANE_DOCS_DIR/components/Asset.md` for fixed canvas sizing. Keep runtime scripts, styles, and data local with relative paths.
- **Teach task agents to use it**: in `STUDIO.md` or a linked skill, instruct task agents how to put each item into the task Asset folder (`AKB_ASSET_DIR`) — either copying/instantiating the Studio's frame files beside the task output, or producing source files for `buildPreviews` to emit into `AKB_ASSET_DIR` — and which card tags to write (`<Asset src="…" />` or `<Asset bundle="asset:<dir>/" />` without `frame=`; `<Set>` for three or more items, leaving collection layout, fullscreen, and downloads to the platform).

```text
my-studio/
├── STUDIO.md                   # teaches task agents to copy/build the frame & write card tags
├── frames/viewer/              # reusable custom Preview Frame (uses window.wildcranePreview)
│   ├── index.html
│   └── viewer.js
└── scripts/build-previews.mjs  # optional buildPreviews hook when source files need compilation

<AKB_ASSET_DIR>/previews/<item>/  # per-item task output, referenced via <Asset bundle="asset:previews/<item>/" />
├── index.html
├── viewer.js
└── data.json
```
