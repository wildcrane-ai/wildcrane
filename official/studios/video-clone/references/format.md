# Breakdown and estimate

Use one source video throughout both previews. If needed, convert it once to a browser-playable MP4 and keep its timing and aspect ratio.

Write `format.yaml` as a YAML list beside the reference. Divide the video into segments from `0` in source order, with adjacent cuts sharing a timestamp. Give each segment a unique `id`, a short `name`, numeric `start` and `end` in seconds, and Markdown `notes` that explain the beat, how it looks and sounds, and how to recreate it. Identify where paid generation would be used.

In the first segment's `notes`, record the subject, the brand and category where relevant, and how any change in subject or category fits the reference's mood. Describe the planned changes to the palette, typography and key visual details, and explain how they apply in the relevant segments.

```yaml
- id: intro
  name: Opening claim
  start: 0
  end: 4.5
  notes: |
    **Subject and design** — Sillwake, a fictional indoor garden controller, shifts
    the reference's analytics product to home gardening. Keep the calm, precise
    mood with an ink-blue and lime palette, humanist type and rounded sensor cards.

    A presenter delivers the claim over a fast push-in. Shoot an original take
    about hands-off watering and land an editable HTML caption on the last word.
- id: demo
  name: Interface demo
  start: 4.5
  end: 12
  notes: |
    Two clicks reveal a watering schedule. Build the sensor cards in HyperFrames
    and generate one voiceover take for the explanation.
```

Summarize the same subject and design direction above the player with the generation estimate. For paid generation, include the currency, total or range, and the quantities and rates behind it. Use current provider prices, link them when available, and flag unpriced items. State when no paid generation is planned. Submit the subject, design direction, segment breakdown and estimate together for confirmation before production.

```markdown
<Asset src="asset:reference.mp4" shots="asset:format.yaml" label="Reference" />
```

In a working folder, copy the Studio's `scripts/` folder and install the validator's YAML dependency once. Use Node 18+ and `ffprobe` to check the shots against the video. Substitute the actual reference path when it differs.

```sh
npm install --prefix ./scripts --no-package-lock
node scripts/validate-assets.mjs format format.yaml reference.mp4
```
