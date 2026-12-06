# Breakdown and estimate

Use one source video throughout both previews. If needed, convert it once to a browser-playable MP4 and keep its timing and aspect ratio.

Write `format.yaml` as a YAML list beside the reference. Divide the video into segments from `0` in source order, with adjacent cuts sharing a timestamp. Give each segment a unique `id`, a short `name`, numeric `start` and `end` in seconds, and Markdown `notes` that explain the beat, how it looks and sounds, and how to recreate it. Identify where paid generation would be used.

```yaml
- id: intro
  name: Opening claim
  start: 0
  end: 4.5
  notes: |
    A presenter delivers the claim over a fast push-in. Use supplied footage
    and an editable HTML caption that lands on the last word.
- id: demo
  name: Interface demo
  start: 4.5
  end: 12
  notes: |
    Two clicks reveal the result. Rebuild the interaction in HyperFrames
    and generate one voiceover take for the explanation.
```

If paid image, voice or video generation is planned, put a short estimate above the player. Include the currency, total or range, and the quantities and rates behind it. Use current provider prices, link them when available, and flag unpriced items.

```markdown
<Asset src="asset:reference.mp4" shots="asset:format.yaml" label="Reference" />
```

In a working folder, copy the Studio's `scripts/` folder and install the validator's YAML dependency once. Use Node 18+ and `ffprobe` to check the shots against the video. Substitute the actual reference path when it differs.

```sh
npm install --prefix ./scripts --no-package-lock
node scripts/validate-assets.mjs format format.yaml reference.mp4
```
