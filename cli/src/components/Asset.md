# Asset

`<Asset src="asset:home.en.html" label="Home" />`

- Keep `label` short, without angle brackets or the enclosing quote.
- Use `variants='{"English":"asset:home.en.html","中文":"asset:home.zh.html"}'` for versions of the same item (include `src` as the default). Show alternatives as separate Assets.
- Use `project:<rel-path>` in `src`, `variants`, `captions`, or `shots` to reference existing project files read-only without copying into task assets (no 100 MB cap; Runner streams large or non-native media on demand while blocking symlinks and sensitive paths).
- Read `$WILDCRANE_DOCS_DIR/components/index.md` for supported formats and built-in `frame` options. Originals are downloadable from the Asset menu.

### HTML & TSX

- **Built-in frames**: use `frame="responsive"` for multi-device or full-page screens, or `frame="responsive-full"` for full content height. Both work with single HTML/TSX files or `bundle="asset:site/"` directories, offer MacBook, landscape iPad, unfolded foldable, and portrait iPhone, and relay custom `window.wildcranePreview` toolbar controls (`$WILDCRANE_DOCS_DIR/preview-frames.md`).
- **Fluid & standalone components**: omit `frame` and canvas size to render 1:1 at the container width with automatic height fitting — preferred for standalone components and partial UI that do not need device viewports. Use `bundle="asset:site/"` (with or without `frame`; pass `src` only for a non-`index.html` entry) for directories with relative dynamic imports or runtime assets. Follow `$WILDCRANE_DOCS_DIR/preview-frames.md` for custom `window.wildcranePreview` height reporting and toolbar controls.
- **Fixed canvas**: omit `frame` and declare `<meta name="wildcrane-preview-canvas" content="<width>x<height>">` in `<head>` or `export const previewCanvas = { width, height }` in TSX only for fixed-size designs that scale proportionally.

### Images

- Set `alt` to the image's intended alternative text.

### Video, audio & HyperFrames

- Add `loop` for muted, control-free looping of a video.
- Use `<Asset src="asset:scene.html" label="Scene" frame="motion" shots="asset:shots.yaml" />` (or `bundle="asset:project/"` with optional `src` to set the project root) for a HyperFrames composition with optional shots. Each language variant must be a HyperFrames `.html` or `.htm` file. The preview supplies GSAP, starts a muted loop matching the composition's orientation (16:9 or 9:16), and lets reviewers switch aspect ratio in the header. Use the bar to play, pause, seek, change speed, or unmute a composition with sound.
- Add `captions="asset:clip.vtt"` (UTF-8 SRT or WebVTT) on audio or video; with `variants`, pass a JSON map keyed by exact variant label.
- Add `shots="asset:shots.yaml"` on video or motion to mark segments (`.yaml`, `.yml`, or `.json`). With `variants`, use one shared list or a JSON map keyed by exact variant label. Each shot has `start` and `end` in seconds (`0 ≤ start < end ≤ duration`), plus optional `name`, Markdown `notes`, and `id`. Keep shots in order without overlaps. Click a marker to jump to its shot. Motion plays through the cuts and shows the current shot's numbered title and notes below the bar. For video, use ← / → to change shots or turn on **Play full video** to keep playing through shot boundaries. Video shots can be used with captions and overlays.
- Add `overlay="asset:overlay.html"` (or a JSON variant map) on video for timed layers at the video's original dimensions using relative paths (no scripts). Set `data-overlay-start` and `data-overlay-end` in seconds (start inclusive, end exclusive):

```html
<div data-overlay-start="1.25" data-overlay-end="3.5">New chapter</div>
<audio src="audio/line-01.mp3" data-overlay-start="1.25" data-overlay-end="3.5"
       data-overlay-volume="0.8" data-overlay-offset="0.15"></audio>
```

Audio clips require a task file and both times (`data-overlay-volume` 0–1 and `data-overlay-offset` in seconds are optional) and mix into preview playback.
