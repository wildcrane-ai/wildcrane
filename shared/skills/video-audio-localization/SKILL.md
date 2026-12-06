---
name: video-audio-localization
description: Select and transcribe video audio, split timed subtitles by speaker, check caption wrapping in Chromium, and mix translated clips against the original picture.
---

# Video audio localization

- **Tracks**: Probe picture and audio with FFprobe. AKB transcribes the first audio stream. Extract the desired stream with FFmpeg when needed and account for its start offset and any trim when mapping transcript times to the picture.
- **Captions**: Split at speaker changes first, then at sentences, clauses, and natural pauses. Keep fixed phrases together and fit the approved reading speed and line limit. Write UTF-8 SRT or WebVTT. For bilingual captions, use one cue with explicit lines in the approved order.
- **Wrap check**: Install Playwright in the project and run `npx playwright install chromium`. Check the generated caption overlay at the video's display size with [check-wrap.mjs](scripts/check-wrap.mjs). Shorten or re-split flagged cues in the subtitle source and visually sample dense frames after rerendering.

  ```sh
  node <skill-dir>/scripts/check-wrap.mjs --overlay captions.html --width 1920 --height 1080 --max-lines 2
  ```

- **Mix**: Supply a background track aligned to video time zero and the manifest used by the preview. [mix.mjs](scripts/mix.mjs) keeps the picture stream and ends the mix on the source timeline. Omitting the manifest makes a reusable background-only MP4. Check sync and levels during review.

  ```sh
  node <skill-dir>/scripts/mix.mjs --video source.mp4 --background background.wav \
    --audio-manifest audio-list.json --out dubbed.mp4
  ```

  The manifest is a JSON array of relative `src` paths with `start` and `end` in video seconds. Optional `offset` skips that many seconds in the clip (default 0). Optional `volume` scales the clip from 0 to 1 (default 1).
