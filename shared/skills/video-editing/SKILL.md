---
name: video-editing
description: Select or pair video-style Skills, source real shot media, apply motion craft and continuity, adapt desktop visuals to 9:16 safe zones, and mix music or micro-SFX for programmatic video compositions.
---

# Video Editing

## Style selection

- **Catalog Skills**: Search `akb template search --category video-style` (`akb template preview <name>` to compare), fetch each chosen Skill into its own folder with `akb template get <name> --to <dir>`, and read its `SKILL.md` and references. When undecided, propose 1–3 options or pairings by name and feel.
- **Supplied Skills**: Accept one or more `SKILL.md` paths, folders, or ZIPs (extracting each into its own folder) and resolve files relative to each package.
- **Combining Skills**: Pair complementary Skills when one covers only part of a video. Keep one Skill per shot, switch at shot boundaries, and unify palette, typography baseline, and continuous music across the video.
- **Fidelity & brief**: Enforce each Skill's palette, typography floors, contrast, and restraint, flagging unsupported capabilities from `coverage.md` and reusing only permitted assets. When no Skill fits, write a restrained topic-led style brief.

## Media sourcing

- **Canvas-native by default**: Leave hooks, typography, comparisons, diagrams, and motion shots as `media: []`; never hand-draw throwaway static mockups to fill a storyboard.
- **Real proof**: Attach external media only when seeing the real subject, official brand SVG, or real UI capture (`screen-demo`) adds proof typography cannot; avoid generic stock clichés and crude clip art.
- **Custom scenes & reactions**: For concrete physical subjects, prefer real footage or text-free generated images via `akb tool image --aspect <ratio> --tier <economy|standard|premium> [--ref <file>] --out <file> "<prompt>"` after cost approval. Keep unwatermarked 1–3 s reaction clips sparse and limited to light social pieces.
- **Formats & gaps**: Use images for static states and muted trimmed MP4 for motion (convert GIFs to MP4). Note third-party clips or missing proprietary assets and ask or propose a fallback instead of placeholders.

## Visual craft & continuity

- **Restraint & proof**: Subtract clutter; separate negative examples visually from the main aesthetic, reveal the actual subject when calling out a flaw, and keep before/after comparisons paired on screen.
- **Continuity**: Across adjacent shots of the same subject, prefer continuous push/pull or selective fade over hard cuts; keep galleries scrolling comfortably in one direction.
- **Timeline & sound**: Keep one top-level visual shot per shot ID matching `shots.yaml` without overlaps and keep narrated shots contiguous on locked audio. Place bundled or supplied music and micro-SFX on the composition clock, or generate an instrumental bed via `akb tool music --seconds <n> --out <audio> "<prompt>"` after cost approval.

## Vertical (9:16) adaptation

- **Crop and pan**: Keep desktop UI at full readable scale—let wide shells bleed off left/right edges and follow focus with tight push-ins and pans instead of shrinking to fit.
- **Reflow layouts**: Turn side-by-side comparisons into vertical stacks or sequential cuts, and wide galleries into 1- or 2-column large-card feeds without cramped empty bands.
- **Safe-zone gate**: Keep the canvas full-bleed `1080×1920` while placing focal titles, logos, captions, callouts, and UI targets inside `x = 120–960 px` (clearing top, bottom, and right short-video overlays). Before review, run a headless Chromium bounding-box check across settled beats and inspect a `9:20` (`864×1920`) center-cropped keyframe strip for breathing room and phone-thumbnail (~360 px) legibility.
