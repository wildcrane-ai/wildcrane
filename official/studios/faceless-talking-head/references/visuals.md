---
title:
  en: HyperFrames composition and delivery
  zh: HyperFrames 合成与交付
---

# HyperFrames composition and delivery

Build an editable project in `video/` using the bundled [HyperFrames skill]($WILDCRANE_STUDIO_DIR/skills/hyperframes/SKILL.md).

## Visual direction

- **Topic-led style, no AI slide clichés**: Derive the visual system, composition, motion, and transitions from the topic (or a supplied style skill) and approved media. Avoid default AI templates: warm beige grid backgrounds with centered white rounded cards, numbered eyebrow tags (`01/`, `STEP 01`), pill-badge clutter, and repeating the same fade-up transition on every shot.
- **Complement captions, never echo narration**: Captions carry the full spoken line; the main canvas presents only focal keywords, numbers, visual structure, or media proof rather than repeating the script verbatim.
- **Real UI and platform safe zones**: For screen demos, highlight the real interface directly without decorative frames, and keep key content and captions clear of player controls and vertical platform overlays.
- **Visual self-check before handoff**: Inspect representative keyframes, shot transitions, and readability at phone-thumbnail width (~360 px) after running HyperFrames checks. If a frame reads like a generic PPT slide or looks cramped or illegible, rework it before presenting `video`.

## Timeline and playback

- Use one top-level visual shot per approved shot ID with matching start and end. Derive `video/shots.yaml` from `media/shots.yaml` in the same order with `id`, `start`, and `end`. Copy `media/voice.m4a` to `video/assets/voice.m4a` and use local relative paths for copies of the approved media.
- Place captions on the locked narration cues. Follow [animated subtitles]($WILDCRANE_STUDIO_DIR/skills/video-subtitles/SKILL.md) for word highlights or [static subtitles]($WILDCRANE_STUDIO_DIR/skills/video-subtitles-static/SKILL.md) and [overlay burn-in]($WILDCRANE_STUDIO_DIR/skills/video-overlay-burn-in/SKILL.md) for standalone footage.
- Craft smooth transitions across shot boundaries and keep the narration continuous. If a revision changes audio timing, update `media/shots.yaml` and `video/shots.yaml` together and reconfirm affected shot media.

Show `<Asset src="asset:video/index.html" frame="motion" shots="asset:video/shots.yaml" />` in `video`. Run the HyperFrames lint and browser checks. Inspect representative frames and transitions, then play and seek the live preview with sound to check media, captions, and sync.

## Delivery

After approval, run the local HyperFrames render and verify the MP4's duration, dimensions, frame rate, and expected streams with FFprobe. Check playable audio and the approved cut points before attaching and delivering the file. Keep masters and intermediates outside the live project, and include WebVTT or the editable project only when requested.
