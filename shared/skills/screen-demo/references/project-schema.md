# Project Schema (`demo/project.yaml`)

`demo/project.yaml` is the editable YAML manifest compiled by `scripts/compile-hf.mjs` into an offline HyperFrames composition. All media paths are relative to `demo/`.

```yaml
version: 2
title: Product walkthrough
aspect: "16:9"
fps: 30
source:
  video: media/screen.mp4
  width: 2560
  height: 1600
  duration: 14.4
  hasAudio: false
  events: media/events.jsonl
crop: { top: 0, right: 0, bottom: 0, left: 0 }
trim: { start: 0, end: 14.4 }
cuts: []
holds:
  - { t: 13.0, duration: 0.9, label: Overview }
speedSegments:
  - { start: 7.2, end: 10.6, rate: 2.2, label: Typing }
background:
  preset: mesh # mesh | sunset | ocean | emerald | obsidian | minimal
  padding: 0.08
  image: null
frame:
  radius: 22
  shadow: 0.42
  border: true
  device: browser # none | macos | browser | iphone
  inset: 10
  insetColor: "rgba(255, 255, 255, 0.14)"
  url: "https://example.com"
  title: ""
motionBlur: { enabled: true, cursor: 0.35, zoom: 0.25 }
cursor:
  enabled: true
  style: macos # macos | touch
  scale: 1.35
  smooth: 0.14
  rotateOnMove: true
  clickRipple: true
  hideIdleSeconds: 3.5
zooms:
  - { start: 2.9, end: 4.3, scale: 1.65, x: 0.14, y: 0.5, intro: 0.42, outro: 0.45, followCursor: true, label: Click CTA }
loupes:
  - { start: 1.35, end: 2.85, x: 0.28, y: 0.5, radius: 0.13, scale: 2.35, followCursor: false, label: Stars }
spotlights:
  - { start: 5.55, end: 7.45, x: 0.25, y: 0.42, w: 0.55, h: 0.16, dim: 0.52 }
annotations:
  - { start: 5.65, end: 7.35, type: callout, x: 0.63, y: 0.31, toX: 0.56, toY: 0.42, text: Install command, color: "#4f46e5" }
titleCards:
  - { start: 0, end: 1.75, title: Product Name, subtitle: Walkthrough, position: lower-third, backdrop: 0.65 }
layoutSegments: []
keystrokes:
  - { t: 8.66, duration: 1.35, label: "⌘ K" }
blurRegions: []
webcam: null
watermark: null
audio:
  clickSound: true
  clickVolume: 0.35
  enhanceVoice: false
  voiceover: null
  music: null
  musicVolume: 0.16
  musicDucking: true
  muteSource: false
captions: null
```

## Field notes

- **`aspect`**: `"16:9"` or `"9:16"`. Compiled standalone compositions also adapt live when switching `16:9` / `9:16` in `frame="motion"`, and expose background preset and `9:16` safe-zone controls in the preview bar.
- **`crop`**: Fractional margins (`0`–`0.45`) trimmed from source edges; coordinates in `events.jsonl`, `zooms`, `loupes`, `spotlights`, `annotations`, and `blurRegions` stay in original source space and remap automatically.
- **`cuts` / `holds` / `speedSegments`**: Defined in source seconds. `cuts` omit ranges; `holds` compile to crisp extracted PNG frames at `t` for `duration` output seconds; `speedSegments` (`rate` `0.25..8`) compile to timed `<video data-playback-rate>` clips.
- **`loupes`**: Circular glass magnifier (`radius: 0.06..0.3`, `scale: 1.25..4.5`) backed by synchronized HyperFrames `<video>`/`<img>` clips; set `followCursor: true` to track pointer motion.
- **`spotlights` & `annotations`**: `spotlights` dim everything outside normalized box `(x, y, w, h)`; `annotations` support `callout`, `arrow`, and `box`.
- **`titleCards` & `captions`**: Timed in **output** seconds (`titleCards.position`: `center` or `lower-third`; `captions`: `{ vtt, position, fontSize, highlightActiveWord }`).
- **`webcam` & `layoutSegments`**: Supports `layout` (`pip` | `split` | `screen` | `camera`), `corner`, `shape` (`circle` | `rounded`), `shrinkOnZoom`, `avoidCursor`, `splitRatio`, `cameraSide`, `mirror`, `colorPreset` (`none` | `warm` | `studio` | `vivid` | `cool`), and `hideRanges`.
- **`audio`**: `compile-hf.mjs` mixes remapped source audio, synthesized click SFX, voiceover, and optional sidechain-ducked music into `assets/audio-mix.m4a` (`<audio class="clip">`).
- **Reusable presets**: Save brand defaults in a YAML file and pass `--preset-file <path>` to `scripts/analyze.mjs`.
