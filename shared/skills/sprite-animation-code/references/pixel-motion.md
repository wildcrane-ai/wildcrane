# Pixel Motion

Use one approved logical sprite and palette for all actions. Both commands emit ordered transparent PNGs and a `contact-sheet.webp` in the action folder. A rerun replaces its numbered frames and removes stale numbered frames.

Both JSON files use `base` (path to the approved sprite PNG, relative to the JSON), `cell: [width, height]` (output in pixels), and optional `scale` (defaults to the largest fitting integer). The base image provides the logical canvas size and its opaque colors. Output is nearest-neighbor, bottom-aligned and horizontally centered in the cell.

Both paths support `ground: {"baselineY": 55, "contactFrames": [0, 3]}`. `baselineY` is the zero-based last occupied row in logical pixels for the listed zero-based frames. Omit `ground` for hover, or omit airborne frames from `contactFrames` to retain their authored height.

## Rig rendering

```sh
uv run --script skills/sprite-animation-code/scripts/render_rig.py --rig RIG.json --action NAME --out-dir DIR
```

- Each **part** has an `id`, `image` (relative PNG path), `offset: [x, y]`, `pivot: [x, y]` (inside the part image), and `z` (back to front). `parent` makes the offset relative to its parent’s pivot. Coordinates increase right and down.
- Each **action** has a frame `count`, optional `ground`, and `tracks` keyed by part ID. A track’s `keys` set `frame` and optionally `translate: [x, y]`, clockwise `rotateDeg`, `scale: [x, y]`, and `visible` (defaults are zero translation/rotation, unit scale, and visible). Key transforms interpolate across the loop. Visibility changes at the key and is inherited by descendants. Optional `root` takes the same track fields plus a canvas-space `pivot` for whole-sprite motion.
- Add a **spring** like `spring: {"lagFrames": 1.5}` to a part or root track to damp its keyed transforms with the given lag. The spring starts in the periodic steady state, including across the loop seam.
- A rig-level **outline** names an opaque base palette color. Without groups, the renderer outlines the full silhouette after compositing. If any parts have an `outlineGroup`, contiguous parts with the same group in draw order share one 1px outline. Ungrouped parts keep their own edges.

## Local reference import

```sh
uv run --script skills/sprite-animation/scripts/sprite_sheet.py prepare-pixel INPUT --source strip --spec SPEC.json --out-dir DIR
```

- For a **strip**, provide `count` and optional `rows` (default 1) and `columns` (defaults to the count divided by rows, rounded up). Fill equal cells left to right, then top to bottom.
- For **video**, use `--source video` with `timestampsMs` in increasing order for one cycle. The command uses FFmpeg from the Runner’s PATH to sample the first video stream at those timestamps.
- Keep a **fixed view** for every pose. `sourceBox: [left, top, right, bottom]` optionally crops the same source-pixel viewport from each cell or sample. The viewport fits the logical canvas at one scale, preserving pose size and relative height. Use native alpha or a flat background, with `keyColor: "#RRGGBB"` to specify the background explicitly. Set `minArea` in logical pixels when tiny detached artifacts need removal.

Inspect the contact sheet and play the loop at target size. Check the silhouette, attachments, contacts, lift, and loop seam before packaging. For a safely mirrorable action, `sprite_sheet.py mirror-frames --contact-sheet` also regenerates its contact sheet.
