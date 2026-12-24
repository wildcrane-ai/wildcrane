---
name: screen-demo
description: Capture scripted browser flows or macOS desktop recordings with 60 Hz pointer and keyboard telemetry, auto-plan zooms and pacing in YAML, and compile them into offline HyperFrames compositions or reusable sub-compositions.
---

# Screen Demo

Turn scripted web flows, macOS desktop recordings, or supplied screen footage into editable HyperFrames demos with smoothed vector cursors, click-driven auto-zoom, glass loupes, spotlights, annotations, device frames, keystroke pills, webcam PiP/split layouts, freeze holds, speed-ups, and synthesized click/voiceover/BGM audio.

## Prerequisites

- **Runtime**: Node.js 22+, `ffmpeg`, `ffprobe`, and Chrome/Chromium (auto-detected or `CHROME_PATH`). macOS desktop capture also requires `swiftc` plus Screen Recording and Accessibility permissions.
- **Voice & rough cut**: Use the calling Studio's `speech-rough-cut` Skill for spoken silence/retake removal, and `hyperframes` Skill for `lint`, `check`, `snapshot`, and final MP4 delivery.

## Source and fixture

- **Real UI only**: Use a permitted checkout (log its revision in agent notes), a live product URL, or supplied recordings. Render real routes or components—never AI-generated UI or hand-drawn fake shells.
- **Offline Demo Fixture**: Stub external auth, API, and sync at their boundaries with seeded data, fixed IDs/timestamps, local assets, and a clean reset before each take. Ask for access, recordings, or an alternate proof when a screen is unreachable.

## Workflow

1. **Acquire raw capture (`raw/`)**:
   - **Scripted web capture**: Hide the OS cursor so the smoothed vector cursor replaces it cleanly; write `raw/script.yaml` per [capture script guide](references/capture-script.md) and run `node scripts/record-web.mjs --script raw/script.yaml --out raw` (supports desktop and `viewport.mobile: true`).
   - **macOS desktop capture**: Run `node scripts/record-mac.mjs --out raw` (`--list-devices` to pick inputs; automatically drops keystrokes in secure password fields).
   - **Supplied video**: Copy the source screen video (and optional webcam, voiceover, music, logo, or `.vtt`) into `raw/` without modifying originals.
   - **Multi-clip stitching (optional)**: Merge multiple captures with `node scripts/concat-clips.mjs --inputs raw/c1,raw/c2 --out raw/merged [--transition cut|fade --fade 0.35]` to normalize streams and offset all event timestamps.
2. **Generate and tune `demo/project.yaml`**:
   - Run `node scripts/analyze.mjs --raw raw --out demo` (optional flags: `--aspect 16:9|9:16`, `--preset`, `--preset-file`, `--zoom`, `--device`, `--inset`, `--voiceover`, `--music`, `--logo`, `--captions`).
   - Tune `crop`, `cuts`, `holds`, `speedSegments`, `zooms`, `loupes`, `spotlights`, `annotations`, `titleCards`, `webcam` (circular/rounded PiP, corner, `shrinkOnZoom`, `avoidCursor`, `hideRanges`), `layoutSegments`, `frame`, `cursor`, `motionBlur`, `watermark`, `audio`, and `captions` in `demo/project.yaml` per [project schema](references/project-schema.md).
3. **Compile into HyperFrames (`video/`)**:
   - **Standalone demo**: Run `node scripts/compile-hf.mjs --project demo/project.yaml --out video [--aspect 16:9|9:16] [--fps 30|60]` to emit `video/index.html`, `video/shots.yaml`, `video/assets/screen.mp4`, hold stills, and mixed `video/assets/audio-mix.m4a`.
   - **Sub-composition inside a larger video**: Pass `--subcomposition <id>` to emit `video/compositions/<id>.html` and `video/assets/<id>/`, then mount the printed host `<div>` in the parent `video/index.html`.
4. **Verify and render**:
   - Run HyperFrames `lint`, `check --json`, and key-frame `snapshot`s per the `hyperframes` Skill. Preview with `<Asset src="asset:video/index.html" frame="motion" shots="asset:video/shots.yaml" />` and render the final MP4 with HyperFrames after approval.
