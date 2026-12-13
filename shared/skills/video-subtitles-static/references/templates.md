# Static subtitle templates

Put `template.md` with `category: subtitle-static` in its frontmatter and `style.css` at the package root. Keep bundled fonts and assets at relative URLs inside the package so offline preview and burn-in resolve them locally.

```sh
node <skill-dir>/scripts/to-overlay.mjs --input subtitles.vtt --out subtitles.html --template ./template
```

- **Markup hooks**: Each cue renders as `<div class="cue"><span class="cue-text">…</span></div>` inside `.subtitle-layer`. Style `.subtitle-layer` for placement and typography, `.cue` for full-cue cards or outlines, and `.cue-text` for per-line backgrounds using `box-decoration-break: clone`.
- **Responsive sizing**: Base typography on viewport units (for example `min(1vh, 1.16vw)`) so one- and two-line cues stay legible and inside both 16:9 and 9:16 frames.
- **Burn-in compatibility**: Avoid relying solely on `backdrop-filter` for legibility; include a translucent backdrop or text shadow that holds contrast when exported as a standalone transparent layer.
