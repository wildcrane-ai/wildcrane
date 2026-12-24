---
name: hyperframes
description: Build, review, and render editable HTML/CSS/GSAP video compositions with the pinned HyperFrames CLI in WildCrane.
metadata:
  source: https://github.com/heygen-com/hyperframes/tree/v0.10.21/skills
  revision: 6c18edaf5331464cd24421c5fd43cad08081e1d8
  version: "0.10.21"
---

# HyperFrames

Read [contract and runtimes](references/contract.md) when writing sub-compositions, variables, non-GSAP runtimes, or fixing lint and layout checks.

## Guardrails

- **Headless only**: never run `preview` or `open`, launch a system browser, or leave a preview server running in a WildCrane task. Put an optional manual `preview` command only in an exported template's README for human use outside WildCrane.
- **No telemetry or remote services**: set `HYPERFRAMES_NO_TELEMETRY=1`, `HYPERFRAMES_NO_PREVIEW_DISCOVERY=1`, `HYPERFRAMES_SKIP_SKILLS=1`, `HYPERFRAMES_NO_UPDATE_CHECK=1`, and `CI=true` on every CLI invocation and project script. Never run `events`, `feedback`, `usage`, `share`, `publish`, or remote `cloud`, `lambda`, or `cloudrun` renders.
- **Pinned toolchain**: require Node.js 22.19+, local headless Chromium, and FFmpeg with `ffprobe`. Default to `npx --yes hyperframes@0.10.21` for new projects, and preserve existing compatible pins and lockfiles. Pass `--skip-skills` to `init` so authoring stays on this bundled skill.
- **Readable text**: show only key text legible at thumbnail size; omit decorative fine print, fake stamps or labels, and footnotes.

## Render contract

1. **Canvas and timing**: give the root in `index.html` a unique `data-composition-id`, `data-start="0"`, `data-duration`, `data-width`, and `data-height`, and size and clip it in CSS. Mark timed elements with `class="clip"`, `data-start`, and `data-duration` in seconds relative to their composition; clips render over `[start, start + duration)`, so land end states before the end. `data-track-index` groups non-overlapping lanes only; paint order is CSS `z-index`.
2. **Duration and scenes**: root `data-duration` sets video length (overrun is cut, early end holds the last frame). Mount sub-compositions via `data-composition-src="compositions/<name>.html"`; wrap each scene's styles, markup, and script inside `<template>`, style its root as `#root`, and match host, scene root, and timeline IDs.
3. **Deterministic timelines**: load GSAP locally and register one paused timeline per composition at the end of its setup (including async font callbacks) as `window.__timelines["<data-composition-id>"] = tl`. Use `fromTo` inside scenes, never `add()` a scene timeline to the root, and set `data-no-timeline` on static compositions. Avoid wall-clock timers, network fetches, unseeded `Math.random()`, and `repeat: -1`.
4. **GSAP and CSS safety**: never tween `display`, `visibility`, or `autoAlpha` on a `.clip` (animate a child; hide nested layers with `autoAlpha`, not `visibility`). Do not combine CSS `transform` with GSAP transforms; animate transforms rather than layout properties.
5. **Media, fonts, and paths**: use project-relative `assets/...` paths (no leading `/`) everywhere, including sub-compositions. Never call `play()`, `pause()`, or seek on media, and omit `crossorigin`. Put timing on `<video>` directly (not its wrapper) with either `data-has-audio="true"` or `muted`. Give every `<audio class="clip">` a unique `id` (missing `id` drops it from the mix), separate tracks for overlapping audio, and `data-volume` or `data-media-start` as needed. Ship non-bundled or offline fonts locally via `@font-face`.
6. **Keep it editable**: author timed elements in HTML with stable IDs rather than generating them in script, and expose copy, brand colors, and swappable media through variables (`data-var-text`, `data-var-src`, `var(--id)`) for reusable templates.

## Live review

- **Motion Preview**: keep the project (with relative paths for trimmed shot clips, fonts, scripts, and scenes) in its own task Asset subfolder so HyperFrames `check`/`render` stays self-contained, point the Studio's `frame="motion"` component at its entry HTML, and refresh in place on revisions. Read large project originals in place and trim into `assets/` rather than copying raw source videos or WAV masters into task assets. Render the final MP4 only after approval.
- **Compressed audio**: use MP3 or AAC (`.m4a`) for timed audio; keep WAV masters outside the synced preview project.
- **Real-time effects**: favor transforms and opacity; keep animated blur, backdrop filters, and other costly effects small or brief, bake static effects into assets, and simplify anything that stutters on play or seek.
- **Playback check**: play and seek the motion Preview with sound to verify playback, cues, and audio sync.

## Verify and render

Run from the composition folder. Set `HYPERFRAMES_BROWSER_PATH` to the local `chrome-headless-shell` binary before checking or rendering.

```sh
export HYPERFRAMES_NO_TELEMETRY=1 HYPERFRAMES_NO_PREVIEW_DISCOVERY=1 HYPERFRAMES_SKIP_SKILLS=1 HYPERFRAMES_NO_UPDATE_CHECK=1 CI=true
npx --yes hyperframes@0.10.21 doctor --json
npx --yes hyperframes@0.10.21 lint
npx --yes hyperframes@0.10.21 check --json
npx --yes hyperframes@0.10.21 snapshot --at 0,1,2
```

For final delivery, run the local render and verify its output.

```sh
npx --yes hyperframes@0.10.21 render --fps 30 --quality delivery --output output.mp4
ffprobe -v error -show_format -show_streams -of json output.mp4
```

- **Environment check**: `doctor --json` always exits 0; gate on `.ok`. Run `browser ensure` if the headless shell is missing. Use `browser ensure --force` if discovery selects a system browser.
- **Inspect before rendering**: fix every `check --json` error and never accept `browserSkipped: true`. Inspect PNGs under `.hyperframes/artifacts/snapshots/`. Choose one of `snapshot --at`, `--range`, or `--composition` to sample, `--zoom` for detail, or `--review` for scene midpoints and transitions. Use `timeline --json` for clip windows and `docs <topic>` for CLI-bundled docs.
- **Verify the MP4**: confirm duration, dimensions, frame rate, video stream, and expected audio stream with `ffprobe`, and use `audio output.mp4 --json` to verify audio presence and levels. Check timing and sound in the task's playable output, and keep the exact render command with the editable project so a clean copy re-renders identically.
