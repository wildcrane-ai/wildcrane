# Video comparison

## Breakdown and keyframes

- **Inspect**: Sample `reference.mp4` against audio to separate hard cuts from continuous moves; for unclear speech cues, transcribe locally or with `akb tool transcribe reference.mp4` after cost approval.
- **Breakdown**: Show `<Asset src="asset:reference.mp4" shots="asset:shots.yaml" />` with brief `notes` (or timed `beats` for a continuous take) covering key visual/audio/UI beats, capture approach per UI shot, and intended pacing changes.
- **Keyframes**: Show three `<Compare>` blocks at distinct moments (reference on A; TSX, HTML, or image on B), labeled with timecode and shot.

## Full video

- **Editable project**: Build in `recreation/`, setting [narration timing](#narration-timing) before coding scenes.
- **Comparison Preview**: Replace the breakdown and keyframes with `<Compare a="asset:reference.mp4" b="asset:recreation/index.html" frame="motion" shots="asset:recreation/shots.yaml" />` when timelines align, or separate playable Assets (recreation in `frame="motion"`, each with its own `shots`) when edits diverge.

### Narration timing

- **Hosted calls**: Get cost approval before hosted `akb tool tts` or `akb tool transcribe` calls unless already covered.
- **`recreation/shots.yaml` contract**: Keep one marker per visual shot on the recreation clock, with global `start`/`end` seconds for any internal `beats`. When consecutive fast cuts share one `segmented-tts` audio segment, keep them contiguous with the same `narration: <segment-id>`.
- **Validate alignment**: Copy `scripts/validate-assets.mjs` and `scripts/package.json` to a scratch folder and run `npm install --ignore-scripts` once for YAML support, then run `node <tools>/validate-assets.mjs alignment recreation/shots.yaml [<transcript.json|captions.vtt>]` (omit the final argument when there is no transcript or captions).

## Deliver

- **Render and check**: Render `recreation.mp4` locally from `recreation/` via HyperFrames and run `node scripts/validate-assets.mjs video recreation.mp4` (`ffprobe` on PATH); rerun the alignment check if final render timing changes.
- **Hand off**: Attach `recreation.mp4` and a ZIP of the renderable `recreation/` folder as downloadable assets in `video`, copy both to any requested destination, and record the paths.
