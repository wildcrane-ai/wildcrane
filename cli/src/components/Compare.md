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

- Two playable sources share one playback bar. Use `frame="motion"` to play one or two HyperFrames compositions, optionally beside a video or an HTML viewer that implements the playback SDK. Either side can hold the composition. The aspect selector resizes the HyperFrames sides. Select a side's speaker to hear it.
- The video supplies the clock when present. For two SDK viewers, A supplies the clock. A shorter side holds its last frame until the shared loop restarts. Audible sides have a sound toggle in their own header.
- With `frame="motion"`, or when A is a video and B is a video or shot storyboard, `shots="asset:shots.yaml"` accepts a YAML or JSON list of `{ "id": "S1", "start": 0, "end": 2.25, "name": "..." }` with unique IDs. Motion allows gaps and numbers shot titles in playback order. Video and storyboard comparisons use contiguous times starting at `0`. For motion or two videos, optional Markdown `notes` appear below the shared playback bar.
- When B is a storyboard, A's storyboard JSON also works as the timeline. B's shot IDs match A's timeline (`$WILDCRANE_DOCS_DIR/components/Storyboard.md`).
