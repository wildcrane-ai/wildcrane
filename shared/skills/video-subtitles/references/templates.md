# Subtitle templates

Put `template.md` with `category: subtitle` in its frontmatter and `style.css` at the package root. Use relative URLs for bundled fonts and assets. Use `--subtitle-unit` to scale a 540 px reference design and bundle `gsap.min.js` for offline rendering.

```sh
node <skill-dir>/scripts/init.mjs --video source.mp4 --cues cues.json --template ./template --out index.html
```

An optional root `motion.js` browser ES module exports a synchronous `animateWords` function.

```ts
export function animateWords(context: {
  gsap: typeof gsap
  timeline: gsap.core.Timeline
  layer: HTMLElement
  sourceStart: number
  duration: number
  cues: Array<{
    element: HTMLElement
    start: number
    end: number
    words: Array<{ element: HTMLElement; start: number; end: number }>
  }>
}): void
```

Add word tweens to the supplied paused timeline. Cue and word times are source-video seconds.
Subtract `sourceStart` to get timeline seconds and clip tweens to `[0, duration]`. When a tween
starts before the sample, use its value at `sourceStart` as the initial value so the sample
matches the same source moment in the full render.

The scaffold handles cue entrances and exits. A cue whose word times are missing or invalid has
an empty `words` array and still animates as a whole. Without `motion.js`, the default word
highlighting applies.

The first ten published presets use the supported compatibility hook
`window.subtitleMotion({ clips }) => paint(time)`. Each clip has `element`, `cue`, `start`, `end`,
`speaker`, `index` and `words`. Each word has `element`, `start` and `end`. Times are relative
to the output start. Clips can include surrounding cues, and `paint(time)` must support seeking.
