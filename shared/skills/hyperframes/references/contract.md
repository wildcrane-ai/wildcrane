# Composition contract and runtimes

Reference details synced from HyperFrames `v0.10.21`. For complete CLI docs, run `npx --yes hyperframes@0.10.21 docs <topic>` (`compositions`, `gsap`, `data-attributes`, `troubleshooting`).

## Project and sub-composition shape

```html
<!-- index.html: declares variables and mounts scenes -->
<html data-composition-variables='[{"id":"headline","type":"string","label":"Headline","default":"Headline"}]'>
  <head>
    <script src="assets/vendor/gsap.min.js"></script>
    <style>
      body { margin: 0; }
      #root { position: relative; width: 1920px; height: 1080px; overflow: hidden; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="4" data-width="1920" data-height="1080">
      <div id="intro" data-composition-id="intro" data-composition-src="compositions/intro.html"
        data-start="0" data-duration="4" data-track-index="1" data-track-kind="graphics"
        data-width="1920" data-height="1080"></div>
    </div>
    <script>
      window.__timelines = window.__timelines || {};
      window.__timelines["main"] = gsap.timeline({ paused: true });
    </script>
  </body>
</html>
```

```html
<!-- compositions/intro.html: everything stays inside <template> -->
<template>
  <style>
    #root { position: absolute; inset: 0; display: grid; place-items: center; background: #132334; color: white; }
    #intro-headline { font: 96px sans-serif; }
  </style>
  <div id="root" data-composition-id="intro" data-width="1920" data-height="1080">
    <h1 id="intro-headline" class="clip" data-start="0" data-duration="4" data-var-text="headline">Headline</h1>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.fromTo("#intro-headline", { opacity: 0.55 }, { opacity: 1, duration: 1.2, ease: "power3.out" }, 0);
    window.__timelines["intro"] = tl;
  </script>
</template>
```

- **Matching IDs**: give the host, scene root, and timeline key the same `data-composition-id`; mismatches cause a 45 s hang per scene and static frames. Styles or scripts outside `<template>` are dropped.
- **Scene isolation**: size `#root` with `inset: 0`, prefix element IDs (`#intro-title`) so assembled IDs stay unique, use `fromTo` (not `from`) so seek-back never drifts, and never `add()` a scene timeline to the root.
- **Nesting and fills**: a nested clip counts `data-start` from its composition (not its parent) and shows only during the parent's window. Put background fills on a full-bleed child rather than the composition root when using shader transitions or HDR media.

## Attributes and variables

| Attribute | Purpose |
| --- | --- |
| `data-start`, `data-duration` | Local seconds; `data-start="intro + 0.5"` chains after `#intro` (spaces required). |
| `data-track-index`, `data-track-kind` | Non-overlapping lane index; `graphics` or `captions` on scene hosts. |
| `data-composition-src`, `data-variable-values` | Mount a scene file; pass per-mount JSON variable overrides. |
| `data-media-start`, `data-playback-rate` | Trim offset into source media; constant speed (`0.1`–`10`). |
| `data-has-audio="true"`, `muted` | Keep or mute `<video>` sound; timed `<video>` requires one of these. |
| `data-volume`, `data-fade-in`, `data-fade-out` | Gain (`1` = 0 dB, up to `3.98` = +12 dB) and edge fades in seconds. |
| `data-link`, `data-sync-origin` | Keep a detached muted `<video>` and `<audio>` retimed together. |
| `data-hidden`, `data-no-timeline` | Hide a clip reversibly; mark a static composition with no timeline. |

- **Variables**: declare `{id, type, label, default}` on `<html>` (`string`, `number`, `color`, `boolean`, `enum`). Bind with `data-var-text="id"`, `data-var-src="id"` (keep a real fallback `src` on media with audio), `var(--id)` in CSS, or `window.__hyperframes.getVariables()` once at init. Variables cannot change root `data-duration`.

## Fonts

- **Bundled families**: Inter, Montserrat, Outfit, Nunito, Oswald, League Gothic, Archivo Black, Space Mono, IBM Plex Mono, JetBrains Mono, EB Garamond, Playfair Display, Source Code Pro, Noto Sans JP, Roboto, Open Sans, Lato, Poppins.
- **Offline reliability**: bundled fonts ship only Latin subsets at select weights. For CJK text, custom weights, or any other family, ship font files under `assets/fonts/` and declare `@font-face` in the file using them (`src: url('assets/fonts/...')`).

## GSAP and other runtimes

- **GSAP**: register `window.__timelines[id]` last (including inside `document.fonts.ready.then(...)`). Place tweens at absolute seconds, measure layout once before building tweens (never in `onUpdate`), use finite `repeat`, seed randomness deterministically, and set `display: inline-block` or `block` on transformed `<span>` elements. Use `window.__hyperframes.fitTextFontSize(text, { fontFamily, fontWeight, maxWidth })` when text must fit a width.
- **Other runtimes**:
  - **CSS `@keyframes`**: finite iterations, `animation-fill-mode: both`, `data-start` on the element.
  - **WAAPI**: `element.animate(..., { fill: "both" })`, call `pause()`, and offset with `delay`.
  - **Lottie / dotLottie**: `autoplay: false`, explicit `loop`, push instances to `window.__hfLottie` (bundle ESM + local WASM for dotLottie).
  - **anime.js v4**: `autoplay: false`, push to `window.__hfAnime`, use `anime.createSeededRandom`.
  - **Three.js / WebGPU / Canvas**: render purely from `e.detail.time` in a `window.addEventListener("hf-seek", ...)` handler; pass async frame work synchronously to `e.detail.waitUntil(promise)` and heavy startup promises to `window.__hf.buildReady[key]`.

## Layout opt-outs and common lint fixes

Use the narrowest layout opt-out when `check --json` flags intentional overlap or bleed (`overflow: hidden` does not silence checks):

| Attribute | Silences |
| --- | --- |
| `data-layout-allow-overflow` | Overflow and text-clipping checks on that wrapper and descendants. |
| `data-layout-bleed="true"` | Intentional crop of primary text. |
| `data-layout-allow-overlap` | Deliberate text layering on that block only. |
| `data-layout-allow-occlusion` | Element intended to cover text. |
| `data-layout-allow-caption-zone` | Intentional copy in the caption band. |
| `data-layout-ignore` | Purely decorative element excluded from layout audit. |

| Lint rule | Fix |
| --- | --- |
| `video_missing_muted` | Add `data-has-audio="true"` or `muted` on timed `<video>`. |
| `video_nested_in_timed_element` | Move timing attributes onto `<video>`, keep its wrapper untimed. |
| `media_missing_id` / `media_crossorigin_breaks_preview` | Add `id` to every `<audio>`; remove `crossorigin`. |
| `gsap_css_transform_conflict` | Remove CSS `transform`; set start state in `gsap.fromTo`. |
| `gsap_animates_clip_element` | Animate a child of `.clip`, or animate `opacity` only. |
| `gsap_timeline_registered_before_async_build` | Register `window.__timelines[id]` at the end of the async callback. |
| `standalone_composition_wrapped_in_template` | Use `<template>` only in mounted scene files, never `index.html`. |
| `subcomposition_root_styled_by_class` / `subcomposition_linked_style_names_root_id` | Style a scene root as `#root` in an inline `<style>` inside `<template>`. |
| `clip_ends_past_root_duration` / `subcomposition_blanks_before_host` | Align root `data-duration` and host slot length with scene content. |
| `missing_data_no_timeline` / `sweep_static` | Add `data-no-timeline` on still compositions, or ensure visible change across 3 s+ videos. |

## Audio and headless troubleshooting

- **Audio levels and sync**: keep music around `data-volume="0.14"` under narration, true peak at or below `-1 dBTP`, and mix around `-16` to `-14 LUFS`. Use `audio <file> --json`, `beats`, and `normalize-audio` to inspect peaks, beats, and loudness.
- **CLI recovery**: raise `--timeout` on heavy `check` or `snapshot` runs. For video codecs Chromium cannot decode, keep the default proxy on for `check` and pass `--proxy` to `snapshot`. Use `clean --dry-run` then `clean` when disk space is tight, keeping `.hyperframes`.
