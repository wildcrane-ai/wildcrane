---
title:
  en: Shot media review
  zh: 逐镜素材审阅
---

# Shot media review

Review only the locked narration and selected media per shot here. Layout, animation, and transitions belong to `video`.

## Shot media panel (`media/shots.yaml`)

Write `media/shots.yaml` inside the task Asset folder and display the compiled panel with `<Asset bundle="asset:media/" label="Shot media" />` (localize `label` to match the task language). `buildPreviews` (`node scripts/build-previews.mjs`) validates `media/shots.yaml`, checks every referenced file, and compiles `media/index.html` automatically during `akb task validate`. Never hand-write panel HTML or per-shot board HTML.

Derive contiguous, non-overlapping shot windows from the locked audio, keep stable unique IDs, and reuse those exact IDs and `start`/`end` times in `video/shots.yaml`. Put the locked preview audio at `media/voice.m4a` and set `audio: voice.m4a` so reviewers can play any shot inline without an extra audio `<Set>`.

```yaml
title: Cable Organization · Shot Media
language: en
audio: voice.m4a
shots:
  - id: s01
    start: 0
    end: 4.2
    text: Give each cable a home.
    media: []
    notes: ""
  - id: s02
    start: 4.2
    end: 11.8
    text: Clip your daily charger to the desk edge.
    media:
      - src: s02/desk-clip.png
        label: Desk-edge cable clip
        alt: Charger clipped to the desk edge
    notes: ""
```

- **Display**: Show all shots in order without filter switches. Align thumbnails below the narration in a responsive grid with enlargement for images and video. For `media: []`, omit labels and placeholders.
- **Files**: Use relative paths to local images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`, `.avif`) or videos (`.mp4`, `.webm`, `.mov`) inside `media/` (no `..` or remote URLs). Image labels appear on hover and in the enlarged view.
- **Review notes (`notes`)**: Leave empty unless a shot needs human attention (such as third-party clip confirmation or a missing proprietary asset spec).

## When to use external media

Use external images or video only when seeing the real subject or motion adds proof, recognition, or impact that typography and canvas graphics cannot.

- **Canvas-native by default**: Keep hooks, arguments, lists, structured comparisons, and simple charts or diagrams as zero-media shots (`media: []`) built in HyperFrames; never pad shots with filler visuals.
- **Product UI and proof**: Use real screenshots, screen recordings, or real product UI code for software features, workflows, data pages, article or post citations, and real results.
- **Concrete referents and brands**: Use external media when narration points to a specific object, scene, person, brand, or logo that viewers should see directly.
- **Memes and reaction clips**: For light or social-style videos, allow brief (1–3 s) static memes or reaction clips on comedic beats, twists, or relatable reactions; skip them for serious topics and keep them sparse.
- **Still vs. video**: Use images for static UI states, citations, brand assets, illustrations, and static memes; use video for live interactions, workflows, motion, or reaction clips, trimmed to the shot window and muted by default unless sound is an intentional cue clear of speech.

## Sourcing media

- **Existing assets first**: Reuse task attachments, user-supplied links or footage, and project assets (such as brand files and screenshots); trim supplied or linked videos locally to the shot window.
- **Product UI and public pages**: Capture clean, borderless high-DPI screenshots or screen recordings of the real product or public page, or render real product code directly; never generate a product UI or dense readable text with AI.
- **Brands and icons**: Pull official SVG or transparent-background assets from the project or primary brand sources rather than redrawing or cropping blurry screenshots.
- **Memes and reaction clips**: Source unwatermarked memes or GIF/reaction clips matching the video's language and tone from public meme/GIF libraries or user packs; convert animated GIFs to MP4 for frame-accurate timing and note third-party clips in `notes` for review.
- **Concrete subjects and custom scenes**: Do not pull generic royalty-free stock photos or stock B-roll. For concrete physical objects, products, or scenes, prefer real footage or style-consistent generated images via `akb tool image --aspect <ratio> --tier <tier> --out <file>` (use `--ref` for consistency; keep generated images text-free with no baked-in labels or callout bubbles) after confirming any unapproved cost. Never hand-draw crude SVG/Canvas clip art for physical subjects; reserve programmatic graphics for typography, data charts, diagrams, and real UI.
- **Missing proprietary assets**: When a shot depends on unavailable private UI, personal footage, or internal data, mark the gap and needed specs in `notes` and ask the user or propose a fallback instead of inserting placeholders.
