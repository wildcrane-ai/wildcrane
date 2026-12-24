# Compare

`<Compare a="asset:sections/hero/design.html" b="asset:sections/hero/reference.html" label="Hero" a-label="Current design" b-label="Reference" />`

- Reference the two source files directly with `asset:<path>` or read-only `project:<rel-path>` (for existing project originals). Optional `label`, `a-label`, and `b-label` override default titles.
- Nested Compare previews are unsupported. Other files use their Asset viewers.

### HTML & TSX

- Sizing, `frame`, and SDK rules follow `$WILDCRANE_DOCS_DIR/components/Asset.md` and `$WILDCRANE_DOCS_DIR/preview-frames.md`.
- Matching `shared: true` controls (including a `frame` applied to two web sides) move to the shared Compare header and sync both sides. With one web side and one screenshot, `frame` applies only to the web side.

### Images

- Two images share a synchronized viewer.

### Video & motion

- Two playable sources share one playback bar. Use `frame="motion"` to play one or two HyperFrames compositions, optionally beside a video or an HTML viewer that implements the playback SDK. Either side can hold the composition. The aspect selector resizes the HyperFrames sides. Select a side's speaker to hear it.
- The video supplies the clock when present. For two SDK viewers, A supplies the clock. A shorter side holds its last frame until the shared loop restarts. Audible sides have a sound toggle in their own header.
- For two videos or `frame="motion"`, `shots="asset:shots.yaml"` accepts a YAML or JSON list. Each entry has a unique `id`, `start`, `end` and `name`. Optional Markdown `notes` appear below the shared playback bar. Use contiguous times from 0 seconds for two videos. Motion allows gaps and numbers shot titles in playback order.
