---
title:
  en: Shot storyboard and media review
  zh: 逐镜分镜与素材审阅
---

# Shot storyboard and media review

Review shot order, pacing, viewer-facing copy or narration, and real external media or UI captures before motion assembly. Motion, transitions, and canvas-native layouts belong to `video`.

## Shot panel (`media/shots.yaml`)

Write `media/shots.yaml` inside the task Asset folder and show `<Asset bundle="asset:media/" label="Shots and media" />` (localized `label`). `buildPreviews` (`node scripts/build-previews.mjs`) validates files and compiles `media/index.html` during `akb task validate`; never hand-write panel HTML.

Keep contiguous, non-overlapping shot windows with stable unique IDs matching `video/shots.yaml`:

- **Narrated videos**: Save locked preview audio at `media/voice.m4a`, set `audio: voice.m4a`, and derive `start`/`end` and `text` from it for inline playback.
- **Non-narrated videos**: Omit `audio`. Use short `name` and plain-language `text` (on-screen copy or visual beat) with planned `start`/`end`; attach only real media, brand assets, or real UI captures (leave `media: []` for canvas-native shots).
- **Viewer-facing language**: Write `name`, `text`, and `label` in plain words describing what viewers see or hear—no engineering jargon or internal IDs.

```yaml
title: Launch Demo · Shots & Media
language: en
# audio: voice.m4a   # narrated videos only
shots:
  - id: s01
    name: Opening hook
    start: 0
    end: 4.5
    text: Define a custom AI Studio in 50 lines of Markdown.
    media: []
    notes: ""
  - id: s02
    name: Real card interaction
    start: 4.5
    end: 11.0
    text: Review the preview and send one chat revision.
    media:
      - src: s02/card-chat.png
        label: Real card and chat drawer
        alt: WildCrane card with chat drawer open
    notes: ""
```

- **Files**: Use relative paths inside `media/` (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`, `.avif`, `.mp4`, `.webm`, `.mov`; no `..` or URLs).
- **Notes**: Leave `notes` empty unless human attention is needed (third-party clip approval or missing asset).

## Media rules

Attach external media only when seeing the real subject, UI, or motion adds proof that typography and canvas graphics cannot.

- **Canvas-native by default**: Leave hooks, typography, comparisons, diagrams, and HyperFrames motion shots as `media: []`; never hand-draw throwaway static mockups to fill `media`.
- **Software UI**: Load [real product UI](product-ui.md) for real screenshots, 60 fps recordings, or mounted components; never substitute fake app shells.
- **Brands and concrete subjects**: Reuse task attachments, project brand SVGs, or permitted Skill assets first; trim supplied clips locally.
- **Custom scenes and reactions**: For concrete physical subjects, prefer real footage or text-free generated images via `akb tool image --aspect <ratio> --tier <economy|standard|premium> [--ref <file>] --out <file> "<prompt>"` after cost approval—avoid stock clichés and crude clip art. Sparse 1–3 s unwatermarked reaction clips are fine only for light social pieces.
- **Formats and gaps**: Use images for static states and muted trimmed video for motion (convert GIFs to MP4). Note third-party clips or missing proprietary assets in `notes` and ask or propose a fallback instead of placeholders.
