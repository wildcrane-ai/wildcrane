---
title:
  en: Video style selection
  zh: 视频风格选择与适配
---

# Video style selection

Pick a catalog `video-style` Skill first, load a user-supplied Skill when provided, or define a written brief when none fits.

## Selecting a style

- **Catalog Skills**: Search with `akb template search --category video-style` (and `akb template preview <name>` to compare), then fetch into an isolated folder with `akb template get <name> --to <dir>` and read its `SKILL.md` and linked references. If undecided, propose 1–3 options in `config` by name and visual/audio feel.
- **Supplied Skill**: Accept a `SKILL.md` path, folder, or ZIP under task assets (extracting safely into an isolated folder) and read it relative to the package.
- **Written brief**: When no Skill fits, derive palette, typography, framing, motion, and sound from the topic; keep design restrained so every visual element and transition serves the shot.

## Fidelity and reuse

- **Enforce Skill floors**: Follow the chosen Skill's palette, typography minimums, contrast, and restraint; never add decorative clutter or undersized, truncated text that breaks legibility.
- **Boundaries**: State only the style name and feel in `config` when used (keep revisions and specs in agent notes). Flag genuinely unsupported capabilities from `coverage.md`, but adapt 16:9 Skills to 9:16 with the rules below instead of rejecting vertical.
- **Original work**: Build shots, timings, and cues for the new subject; reuse only permitted Skill assets.

## Vertical (9:16) adaptation

For any 9:16 (`1080×1920`) video, including 16:9 Skill or desktop UI adaptations:

- **Crop and pan, never shrink-to-fit**: Keep desktop UI at full readable scale—let wide shells bleed off left/right edges and follow focus with tight push-ins and pans instead of cramming a full window into tiny text.
- **Reflow layouts**: Turn side-by-side comparisons into vertical stacks or sequential cuts, and wide galleries into 1- or 2-column large-card feeds scrolling smoothly in one direction, avoiding empty bands above and below cramped cards.
- **Safe zones**: Keep the canvas standard `9:16` (`1080×1920`) with full-bleed backgrounds so `9:16` players never letterbox, while composing key titles, logos, code, focal visuals, and UI targets inside `x = 120–960 px` (`120–140 px` preferred margins) so tall-phone (`19.5:9`–`20:9`) aspect-fill cropping (`~72–108 px` per side) never clips them, and clearing top, bottom, and right short-video overlays.
