# Capture Script & Recording Guide

## 1. Scripted browser capture (`scripts/record-web.mjs`)

Write `raw/script.yaml` and run `node scripts/record-web.mjs --script raw/script.yaml --out raw`.

```yaml
url: "https://example.com"
viewport:
  width: 1280
  height: 800
  deviceScaleFactor: 2
  mobile: false
fps: 60
hideNativeCursor: true
steps:
  - action: wait
    ms: 700
  - action: click
    selector: "a[href*='docs']"
    label: Open docs
  - action: type
    selector: "input[type='search']"
    text: quick start
    delayMs: 55
  - action: press
    key: Enter
    modifiers: []
  - action: scroll
    deltaY: 420
    durationMs: 700
  - action: loupeSelector
    selector: ".metric-badge"
    scale: 2.3
    duration: 2.0
  - action: spotlightSelector
    selector: ".result-card"
    duration: 2.0
  - action: blurSelector
    selector: ".user-email"
  - action: wait
    ms: 800
```

### Supported actions

- **`goto`**: `{ action: goto, url: "...", waitMs: 600 }` — navigate mid-recording.
- **`wait`** / **`waitForSelector`**: pause (`ms`) or wait for an element (`selector`, `timeoutMs`).
- **`move` / `hover` / `click` / `dblclick`**: move along a curved path to `selector` or normalized `{ x, y }` and record bounds for auto-zoom and click SFX.
- **`type`**: focus `selector` (if set) and type `text` with per-character `delayMs` (default `52`).
- **`press`**: press a key or shortcut (`key`, `modifiers: [Meta|Control|Alt|Shift]`) logged for keystroke pills.
- **`scroll`**: smooth wheel scroll (`deltaY`, `deltaX`, `durationMs`).
- **`blurSelector` / `spotlightSelector` / `loupeSelector`**: measure the element box in viewport coordinates and record privacy blur, spotlight, or glass loupe entries in `raw/capture.json`. Set `waitMs` at least as long as `duration` (in ms) before any following `scroll` or navigation so the highlighted target stays inside the frame.
- **`marker`**: `{ action: marker, label: "...", scale: 1.8 }` — hint an explicit zoom range.
- **`eval`**: run JS to prepare demo state or dismiss cookie banners.

### Mobile & offline pages

- **Mobile viewports**: Set `viewport: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }` so `analyze.mjs` pairs `frame.device: iphone` and `cursor.style: touch`.
- **Offline fixtures**: Serve local apps or `file://` URLs with `hideNativeCursor: true` so the smoothed vector cursor replaces the OS pointer cleanly.

## 2. macOS desktop capture (`scripts/record-mac.mjs`)

```sh
node scripts/record-mac.mjs --list-devices
node scripts/record-mac.mjs --out raw --screen 1 --fps 60 --duration 20
```

- **Permissions**: Requires macOS **Screen Recording** and **Accessibility** permissions.
- **Privacy**: Checks `IsSecureEventInputEnabled()` and drops keystrokes inside secure password prompts.
- **Optional inputs**: Pass `--audio <idx>` for microphone audio and `--webcam <idx>` for `raw/webcam.mp4`.

## 3. Multi-clip stitching (`scripts/concat-clips.mjs`)

```sh
node scripts/concat-clips.mjs --inputs raw/clip1,raw/clip2 --out raw/merged --transition fade --fade 0.35
```

- Normalizes resolution, frame rate, and audio across clips and offsets all `events.jsonl`, `markers`, `blurRegions`, `spotlights`, and `loupes` timestamps automatically.
