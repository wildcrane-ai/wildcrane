# Preview frames

Use a Preview Frame to review websites and motion compositions in built-in stages, or run your own sandboxed HTML viewer with toolbar controls, shared state, and playback.

The offline copy is `$WILDCRANE_DOCS_DIR/preview-frames.md`.

## How a Preview fits together

| Layer | What it does |
| --- | --- |
| Output | The web page, rendered TSX, email, slide, or other file you want to review. Download always returns the original file. |
| Preview Frame | Sets up the viewing area, reports height, and declares toolbar controls through the Preview Frame SDK. Choose a built-in frame or build an HTML viewer that uses the SDK. |
| Preview component | `Asset`, `Set`, `Compare`, or `Storyboard` handles layout, toolbar, shared state, and fullscreen. |

## Use a built-in frame

Read `$WILDCRANE_DOCS_DIR/components/index.md` to see the current list of built-in frames, supported formats, and components.

- `responsive` — fixed viewports for MacBook (1470 × 956, default), landscape iPad (1180 × 820), unfolded foldable (890 × 626), and portrait iPhone (402 × 874). Longer pages scroll inside the device. MacBook has no bezel, iPad and foldable have a slim rounded bezel, and iPhone has phone chrome and safe areas. On MacBook, isolated content with large surrounding margins auto-fits in the card up to 1:1.
- `responsive-full` — expands to the full content height in the card at the same four widths without device chrome, including after layout changes, with the same MacBook auto-fit behavior.
- `motion` — plays HyperFrames in 16:9 (1920 × 1080) or 9:16 (1080 × 1920). The stage auto-selects portrait or landscape from the composition's declared size (or paired video in Compare), starts muted and looping, and provides a playback bar.

```markdown
<Asset src="asset:home.tsx" label="Home page" frame="responsive" />

<Compare a="asset:hero/design.html" b="asset:hero/reference.html" label="Hero section" frame="responsive-full" />

<Storyboard src="asset:storyboard.yaml" label="Page sequence" />

<Asset src="asset:scene.html" label="Scene" frame="motion" />

<Compare a="asset:original.mp4" b="asset:scene.htm" label="Original and scene" frame="motion" shots="asset:shots.yaml" />
```

Hover or focus a device icon to see the viewport dimensions, or the width in full-height mode. The selected device carries across previews on the same task, including Set items, Compare sides, Storyboard items, and fullscreen. Screenshots keep their original layout. Set `frame` on each eligible Asset in a Set or Storyboard (e.g. `frame: responsive` in the YAML list). Automated render checks use MacBook and iPhone, or the declared size for a fixed canvas.

In fullscreen, the preview starts fitted to the selected device and longer pages scroll inside it. MacBook shows the full viewport width. Pinch or double-tap to zoom, drag to pan, and use Reset to return to the fitted view. Use View landscape to rotate the preview on a phone.

Responsive frames accept `.html`, `.htm`, or `.tsx`, including `bundle=` directories (serving `index.html` or `index.htm` when `src` is omitted), and relay up to 5 custom `window.wildcranePreview` toolbar controls alongside the device switcher. Omit `frame` and canvas size for standalone components or fluid HTML/TSX so they render 1:1 at the container width and auto-fit height (explicit `window.wildcranePreview.resize()` overrides auto-measured height). Omit `frame` for a fixed preview canvas (`previewCanvas` / `wildcrane-preview-canvas`).

Use `motion` on an Asset or Compare containing HyperFrames `.html` or `.htm` with a `data-composition-id` root. A Compare may pair the composition with a video, a second composition, or ordinary HTML. The aspect options affect only the compositions. Read `context.sharedState["motion-aspect-ratio"]` and subscribe with `onContext` to adapt a composition's layout live. Fixed compositions fit inside the selected viewport. Use `setControls` for optional settings such as a theme.

Keep nested motion projects in their own folders, or pass `bundle="asset:project/"` (with optional `src` for a nested entry) to set the project root. WildCrane validates and compiles compositions mounted with `data-composition-src` and syncs the project folder so scripts can load local media. Hidden files and directories are skipped. Downloads use the original HTML.

Timed audio and video tracks play at the shared timeline's speed. Add `data-has-audio="true"` on a timed video to declare its sound before playback. Keep visual-only tracks marked `muted`. Resync existing motion previews to enable the sound controls.

To migrate an older `.hf.html` preview, add `frame="motion"` to its Asset or Compare. Resync existing motion previews to generate their compiled HTML. Unframed HTML uses the regular web preview.

## Build a custom frame

When built-in `Asset` renderers and preset frames (`responsive`, `responsive-full`, `motion`) cannot present a domain output the way a reviewer evaluates it, ship your own HTML viewer as a custom Preview Frame. Omit `frame` on `Asset` so your viewer owns the stage while WildCrane still handles `Set`, `Compare`, `Storyboard`, fullscreen, and original-file downloads.

### When a custom frame helps

Any output that needs interactive inspection, custom chrome, or coordinated multi-modal review is a fit for a custom frame:

- **CAD, mechanical & architectural viewers**: inspect assemblies, schematics, or floor plans with layer toggles, cross-sections, measurement overlays, or exploded views.
- **Sheet music & multi-track audio review**: render notation, waveforms, or stems with mute/solo controls and a playhead synced to the host playback bar.
- **Mobile & social article shells**: check newsletters, social cards, or platform-specific posts inside an accurate mobile reader shell, dark-mode toggle, or feed crop.
- **Interactive data & technical reports**: let reviewers filter tables, toggle chart series, or inspect annotations on papers and benchmarks directly in the review card.

Real WildCrane Studio examples:

- **Programmatic Video (`media` shot panel)**: compiles `media/shots.yaml`, the locked narration audio (when voiced), and per-shot images, clips, or UI captures via `buildPreviews` into one interactive bundle (`<Asset bundle="asset:media/" />`) where reviewers read the script, audition any shot inline, and zoom into candidate media.
- **WeChat Official Account mobile article frame**: wraps formatted article HTML inside a phone reader shell with realistic header chrome, typography, and reading width so reviewers inspect mobile presentation before publishing.
- **Spritesheet & 3D diorama inspectors**: Studio viewers built on HTML5 Canvas or Three.js that expose animation-clip dropdowns, playback speed, aspect-ratio switches, or camera presets in the review toolbar through `window.wildcranePreview`.

### Sandboxed iframe architecture

A custom Preview Frame is a client-side web app running inside an isolated `iframe` managed by WildCrane:

- **Isolated sandbox**: single-file HTML previews run in a sandboxed `iframe` (`allow-scripts`), while `bundle` folders run on an isolated origin (`allow-scripts allow-same-origin`) so relative ES modules, stylesheets, JSON, fonts, and media load cleanly. Bring any frontend stack — vanilla HTML/JS, SVG, Canvas, WebGL/Three.js, WebAudio, or prebuilt framework output.
- **Single HTML vs. `bundle` directory**: use `<Asset src="asset:viewer.html" />` when the viewer is self-contained in one file; use `<Asset bundle="asset:viewer/" />` (serving `index.html` by default, or pass `src` for another entry file) when the viewer loads local data, scripts, or media dynamically.
- **Offline, local-only assets**: isolated previews enforce a strict Content Security Policy (`default-src 'none'`, `connect-src 'self' data: blob:` on sandboxed bundle origins or `connect-src data: blob:` in `srcDoc`, `form-action 'none'`). External CDNs, remote fonts, and cross-origin network fetches are blocked — keep every script, style, font, image, audio file, and dataset local with relative paths inside the preview folder (or inline `data:` / `blob:` URLs).
- **Automatic bridge injection**: WildCrane injects `window.wildcranePreview` before preview scripts execute and relays host events over `postMessage`, so no external SDK package is needed.

### Sizing, controls, and shared state

Use `window.wildcranePreview` to coordinate sizing, native toolbar controls, and reviewer state with the host:

- **Auto-fit height vs. fixed canvas**: fluid viewers render 1:1 at the container width and auto-measure height. Call `resize(height)` with the rendered height in CSS pixels whenever dynamic layout height changes to take explicit control (the host manages sizing in fullscreen). For fixed-aspect canvases that should scale proportionally, omit `frame` and declare `<meta name="wildcrane-preview-canvas" content="<width>x<height>">` in `<head>` (or `export const previewCanvas = { width, height }` in TSX).
- **Toolbar controls**: call `setControls(controls)` to register up to 6 controls in the host review bar — `segmented` (2–5 options), single-select `dropdown` (1–20 options), and `button` (`pressed`, `disabled`) — and subscribe with `onControl((id, value) => ...)`. Use unique IDs (`^[A-Za-z0-9_-]{1,64}$`), labels up to 80 chars, and option values up to 128 chars.
- **Host context & cross-item shared state**: read `context` (`locale`: `en` or `zh`; `mode`: `card`, `set`, `compare`, `storyboard`, or `fullscreen`; and `sharedState`) and subscribe with `onContext(listener)`. Set `shared: true` on selectors to preserve choices across `Set` and `Storyboard` items or sync matching selectors across both sides of `Compare`. Both `onControl` and `onContext` return an unsubscribe function.

```html
<main id="preview"><p style="color: #2463a1">Preview output</p></main>
<script>
  const sdk = window.wildcranePreview;
  const content = document.querySelector('#preview');
  if (sdk) {
    const id = 'view';
    const options = [{ value: 'color', label: 'Color' }, { value: 'gray', label: 'Grayscale' }];
    let value = 'color';
    function show(next) {
      if (!options.some(option => option.value === next)) return;
      value = next;
      content.style.filter = value === 'gray' ? 'grayscale(1)' : '';
      sdk.setControls([{ type: 'segmented', id, label: 'View', options, value, shared: true }]);
    }
    sdk.onControl((key, next) => { if (key === id) show(next); });
    sdk.onContext(({ sharedState }) => {
      if (sharedState[id] !== undefined && sharedState[id] !== value) show(sharedState[id]);
    });
    show(sdk.context.sharedState[id] ?? value);
    const resize = () => sdk.resize(Math.ceil(content.getBoundingClientRect().height));
    new ResizeObserver(resize).observe(content);
    resize();
  }
</script>
```

Supported control icons: `desktop`, `mobile`, `tablet`, `laptop`, `tablet-landscape`, `foldable`, `code`, `eye`, `layers`, `grid`, `landscape`, `portrait`, `sun`, `moon`, `play`, `pause`, `refresh`, `sliders`, `zoom-in`, `zoom-out`.

### Playback

A custom viewer can share the host's playback bar and Compare timeline:

```ts
type PreviewPlayback = {
  duration: number;
  time: number;
  paused: boolean;
  ready?: boolean;
  failed?: boolean;
  loop?: boolean;
  rate?: number;
  muted?: boolean;
  hasAudio?: boolean;
};

type PreviewPlaybackAction =
  | { type: "play" }
  | { type: "pause" }
  | { type: "seek"; time: number }
  | { type: "rate"; rate: number }
  | { type: "muted"; muted: boolean };

interface PreviewFrameApi {
  setPlayback(state: PreviewPlayback | null): void;
  onPlayback(listener: (action: PreviewPlaybackAction) => void): () => void;
}
```

Register the initial state and report updates as the timeline plays or responds to a command. Report finite seconds for `time` and `duration`, use `ready: false` while loading, and set `failed: true` if playback cannot initialize. Call `setPlayback(null)` to unregister. `onPlayback` returns an unsubscribe function. Handle seek and rate changes without starting a paused timeline. At the end, report the duration as the final time and set `paused: true` so the host can restart the shared loop. A viewer that provides audio should report both `muted` and `hasAudio` and support the `muted` action.

### Reuse and validate in a Studio

To reuse a custom Preview Frame across every task in a Studio, bundle the viewer inside the Studio folder and teach task agents how to populate it:

```text
my-studio/
├── STUDIO.md                   # declares buildPreviews (optional) and card tag rules
├── frames/viewer/              # reusable HTML viewer using window.wildcranePreview
│   ├── index.html
│   └── viewer.js
└── scripts/build-previews.mjs  # optional compiler & validator run during akb task validate

<AKB_ASSET_DIR>/previews/<item>/  # task output mounted with <Asset bundle="asset:previews/<item>/" />
├── index.html
├── viewer.js
└── data.json
```

1. **Author the viewer in the Studio**: keep the reusable HTML frame (and any local helper libraries) inside the Studio folder with relative paths only.
2. **Choose direct copy or `buildPreviews`**:
   - **Direct copy**: instruct task agents in `STUDIO.md` (or a bundled skill) to copy the viewer folder into the task Asset folder alongside task outputs (such as `data.json` or media) and reference `<Asset bundle="asset:previews/<item>/" />` without `frame`.
   - **Compile with `buildPreviews`**: set `buildPreviews: node scripts/build-previews.mjs` (or another local command) in `STUDIO.md` frontmatter. Task agents write only structured source files (such as YAML manifests and local media), and the hook compiles the HTML bundle automatically.
3. **Validate with `akb task validate <id>`**: when `buildPreviews` is set, `akb task validate <id>` runs the command from the Studio root before validating the card, passing `AKB_TASK_ID`, `AKB_CARD_FILE`, `AKB_ASSET_DIR`, `AKB_PROJECT_DIR`, and `AKB_STUDIO_DIR`. Read only from those paths (using `AKB_PROJECT_DIR` read-only to validate `project:<rel-path>` references), write generated files into `AKB_ASSET_DIR`, run offline without external credentials, keep repeat runs safe without mutating source files, and exit nonzero with an actionable error on `stderr` when inputs or referenced local files are invalid.

See [STUDIO.md](/docs/studio-md) (`$WILDCRANE_DOCS_DIR/studio-md.md`), [Preview formats](/docs/previews) (`$WILDCRANE_DOCS_DIR/previews.md`), and `$WILDCRANE_DOCS_DIR/components/Asset.md` for complete Studio and component usage.
