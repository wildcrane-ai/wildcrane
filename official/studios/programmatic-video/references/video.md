---
title:
  en: HyperFrames composition and delivery
  zh: HyperFrames 合成与交付
---

# HyperFrames composition and delivery

Build an editable composition in `video/` using the bundled [HyperFrames skill]($WILDCRANE_STUDIO_DIR/skills/hyperframes/SKILL.md).

## Visual craft

- **Style and restraint**: Follow the selected [video style](style.md) and [vertical adaptation](style.md#vertical-916-adaptation) for 9:16. Subtract rather than pile on—every ornament and motion must serve what the shot communicates.
- **Visual proof**: Separate negative examples visually from the main aesthetic, reveal the actual subject when calling out a flaw, and keep reference or before/after comparisons on screen (or clearly paired) when proving an improvement.
- **Continuity and motion**: Across adjacent shots of the same subject, prefer continuous push/pull or selective fade over hard cuts; keep galleries scrolling comfortably in one direction.
- **Legibility and self-check**: Keep key visuals, UI, and captions phone-legible and clear of player controls and vertical safe zones; rework tiny text, shrunk UI, clipped edges, dead space, or clutter before presenting `video`.

## Timeline, sound, and markers

- **Shot sync**: Keep one top-level visual shot per shot ID with matching `start` and `end`, within duration and free of overlaps. Derive `video/shots.yaml` (with `id`, `start`, `end`, and optional `name` and `notes`) from `media/shots.yaml` when `media` is used; when editing an existing HyperFrames project directly, update `video/shots.yaml` in place. Use local relative paths for media inside `video/`.
- **Narration and captions (narrated videos only)**: Use `video/assets/voice.m4a` (copied from `media/voice.m4a` when `media` is used), keep shots sharing a narration segment contiguous, and follow [narration and subtitles](narration.md#subtitles-and-captions). If a revision changes audio timing, update `video/shots.yaml` (and `media/shots.yaml` when used) together.
- **Music and SFX**: Place music and micro-SFX against the composition clock. Prefer bundled Style Skill beds/SFX, supplied tracks, or local audio; to generate an instrumental bed via Cloud after cost approval, run `akb tool music --seconds <n> --out <audio> "<prompt>"`.

## Live preview check

Show only `<Asset src="asset:video/index.html" frame="motion" shots="asset:video/shots.yaml" />` in `video` (do not render or attach an MP4 during review).

- **HyperFrames and playback checks**: From `video/`, run HyperFrames `lint`, browser `check`, and representative `snapshot`s per the [HyperFrames skill]($WILDCRANE_STUDIO_DIR/skills/hyperframes/SKILL.md#verify-and-render); play and seek across shot boundaries and key beats to verify visual style, pacing, ~360 px legibility, transitions, captions, and audio sync.
- **Vertical (`9:16`) safe-zone gate**: Before presenting `video`, run a headless Chromium bounding-box check across every shot's settled beats confirming key text, logos, captions, callouts, and focal elements stay within `x = 120–960 px` (excluding intentional edge-bleed backgrounds or wide UI pans), and inspect a `9:20` center-cropped (`864×1920`) keyframe strip from the snapshots (saved in working files) to verify edge breathing room and zero clipping.

## Delivery

- **Render and verify**: After `video` is approved, render locally to `video.mp4` via HyperFrames. Run `ffprobe` to verify expected duration, dimensions, frame rate, and audio/video streams, then play the encoded file to confirm audio, action, and cut points match the approved preview.
- **Deliver files**: Keep rendered MP4, masters, and intermediates outside `video/`, and do not attach the MP4 in the `video` Preview (the HyperFrames preview already covers playback). Include WebVTT captions or a ZIP of the editable `video/` project (with local assets, UI source revision/fixture when used, and exact re-render command verified from clean extraction) when requested, then copy deliverables to the requested destination or a project subdirectory and record their paths.
