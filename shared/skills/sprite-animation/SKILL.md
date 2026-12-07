---
name: sprite-animation
description: Create, align, revise, and export 2D character sprite sheets and animated scene clips from text prompts, photos, or reference art. Produces transparent frame sequences, uniform grid atlases, TexturePacker JSON, and standalone animated WebP/GIF clips.
---

# 2D Sprite Animation

Reusable pipeline for character-consistent 2D sprite animations across desktop pets, 2D games, and animated stickers.

## Workflow

1. **Design and lock the base character**: Generate or clean up one canonical front/idle character image on a flat solid background (chroma green `#00FF00` or pure white when the character contains green) or native transparency. Keep the silhouette compact, readable at target cell size, and free of ground shadows, text, or floating detached clutter. Wait for user confirmation before generating multi-action sets.
2. **Generate one action per sheet**: Use `akb tool image --ref <base-character> --aspect 16:9` (or another available image tool) to generate an ordered sequence of `N` poses for one action on the same flat solid or transparent background—use 1 row for `4–5` frames or a `2×3`/`2×4` grid for `6–8` frames so each pose stays sharp. Specify frame count, pose progression, consistent scale, and zero grid lines, numbers, or cast shadows.
3. **Extract, key, and anchor-align**: Run `scripts/sprite_sheet.py extract-strip` with `--rows` for multi-row grids and `--base <base-character>` (plus `--ref-frame` when a pose matches the base silhouette) to isolate `N` frames, remove flat backgrounds with edge despill, lock scale across actions, and align every frame to a bottom-center anchor inside `cell_w × cell_h`.
4. **Inspect quality**: Check extracted frames on both light and dark backgrounds for extra or missing limbs, clipped parts, interior holes, color fringe, scale jumps, or broken loops. Regenerate only defective sheets.
5. **Assemble and export live previews**: Run `scripts/sprite_sheet.py assemble` to pack named action folders into a uniform grid atlas and TexturePacker Hash JSON, and `scripts/sprite_sheet.py export-clips` to emit standalone transparent animated `.webp`/`.gif` clips per action. See [preview and alignment rules](references/texturepacker-preview.md).
6. **Revise a single action in place**: Keep aligned frames in per-action folders (`actions/<action>/`). When revising an action, regenerate only that strip, replace its frames, and rebuild the atlas and live outputs while keeping all untouched actions pixel-identical.

## Style and Readability Rules

- **Ground every row**: Pass the confirmed canonical base character via `--ref` for every strip generation; pass a second reference when matching adjacent sequences (such as directional turns).
- **Keep props attached**: Keep held props overlapping the character silhouette so connected-component extraction and alpha cleanup stay crisp.
- **Mirror safely**: Use `scripts/sprite_sheet.py mirror-frames` for opposite horizontal locomotion only when character asymmetry and props remain valid when flipped.
