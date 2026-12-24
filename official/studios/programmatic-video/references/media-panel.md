---
title:
  en: Shot panel format
  zh: 逐镜面板格式
---

# Shot panel format

Write `media/shots.yaml` inside the task Asset folder and show `<Asset bundle="asset:media/" label="Shots and media" />` (localized `label`). `buildPreviews` (`node scripts/build-previews.mjs`) validates files and compiles `media/index.html` during `akb task validate`; never hand-write panel HTML.

- **Contiguous windows**: Keep non-overlapping shot windows with stable unique IDs matching `video/shots.yaml`.
- **Narrated videos**: Save locked preview audio at `media/voice.m4a`, set `audio: voice.m4a`, and derive `start`/`end` and `text` from it for inline playback.
- **Non-narrated videos**: Omit `audio`, set short viewer-facing `name` and `text` with planned `start`/`end`, and leave `media: []` for canvas-native shots.
- **Files & notes**: Reference files with relative paths inside `media/` or read-only `project:<rel-path>` for project source media (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`, `.avif`, `.mp4`, `.webm`, `.mov`, plus `audio`; no symlinks, `..`, or URLs). Leave `notes` empty unless human attention is needed (third-party clip approval or missing asset).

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
        alt: Card with chat drawer open
    notes: ""
```
