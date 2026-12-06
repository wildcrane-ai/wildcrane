# Compare

`<Compare a="asset:sections/hero/design.html" b="asset:sections/hero/reference.html" label="Hero" a-label="Current design" b-label="Reference" />`

- Reference the two source files directly. Optional `label`, `a-label`, and `b-label` override default titles.
- Nested Compare previews are unsupported. Other files use their Asset viewers.

### HTML & TSX

- Sizing, `frame`, and SDK rules follow `$WILDCRANE_DOCS_DIR/components/Asset.md` and `$WILDCRANE_DOCS_DIR/preview-frames.md`.
- Matching `shared: true` controls (including a `frame` applied to two web sides) move to the shared Compare header and sync both sides. With one web side and one screenshot, `frame` applies only to the web side.

### Images

- Two images share a synchronized viewer.

### Video & Storyboard

- Two playable sources share one playback bar. Use `frame="motion"` to play one or two HyperFrames compositions, optionally beside a video or an HTML viewer that implements the playback SDK. Either side can hold the composition. Omit `shots` with `motion`. The aspect selector resizes only the HyperFrames sides.
- The video supplies the clock when present. For two SDK viewers, A supplies the clock. A shorter side holds its last frame until the shared loop restarts. Audible sides have a sound toggle in their own header.
- When A is a video and B is a video or shot storyboard, `shots="asset:shots.yaml"` accepts a YAML or JSON list of `{ "id": "S1", "start": 0, "end": 2.25, "name": "..." }` with unique IDs and contiguous times in seconds starting at `0`. A's storyboard JSON also works.
- When B is a storyboard, its shot IDs match A's timeline (`$WILDCRANE_DOCS_DIR/components/Storyboard.md`).
