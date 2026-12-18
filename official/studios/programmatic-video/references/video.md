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
- **Legibility and self-check**: Keep key visuals, UI, and captions clear of player controls and vertical overlays. After HyperFrames checks, inspect keyframes, transitions, and ~360 px readability, reworking tiny text, shrunk UI, dead space, or purposeless clutter before presenting `video`.

## Timeline, sound, and markers

- **Shot sync**: Use one top-level visual shot per approved shot ID with matching `start` and `end`. Derive `video/shots.yaml` in order from `media/shots.yaml` (with `id`, `start`, `end`, and optional `name` and `notes`), keeping ranges within duration and free of overlaps. Use local relative paths for copies of approved media inside `video/`.
- **Narration and captions (narrated videos only)**: Copy `media/voice.m4a` to `video/assets/voice.m4a`, keep shots sharing a narration segment contiguous, and follow [narration and subtitles](narration.md#subtitles-and-captions). If a revision changes audio timing, update `media/shots.yaml` and `video/shots.yaml` together and reconfirm affected shots.
- **Music and SFX**: Place music and micro-SFX against the composition clock. Prefer bundled Style Skill beds/SFX, supplied tracks, or local audio; to generate an instrumental bed via Cloud after cost approval, run `akb tool music --seconds <n> --out <audio> "<prompt>"`.

## Live preview check

Show only `<Asset src="asset:video/index.html" frame="motion" shots="asset:video/shots.yaml" />` in `video` (do not render or attach an MP4 during review). From `video/`, run HyperFrames `lint`, browser `check`, and representative `snapshot`s per the [HyperFrames skill]($WILDCRANE_STUDIO_DIR/skills/hyperframes/SKILL.md#verify-and-render). Play and seek the live preview across shot boundaries and key action beats, checking visual style, pacing, UI/text legibility, transitions, captions, and audio sync.

## Delivery

- **Render and verify**: After `video` is approved, render locally to `video.mp4` via HyperFrames. Run `ffprobe` to verify expected duration, dimensions, frame rate, and audio/video streams, then play the encoded file to confirm audio, action, and cut points match the approved preview.
- **Deliver files**: Keep rendered MP4, masters, and intermediates outside `video/`, and do not attach the MP4 in the `video` Preview (the HyperFrames preview already covers playback). Include WebVTT captions or a ZIP of the editable `video/` project (with local assets, UI source revision/fixture when used, and exact re-render command verified from clean extraction) when requested, then copy deliverables to the requested destination or a project subdirectory and record their paths.
