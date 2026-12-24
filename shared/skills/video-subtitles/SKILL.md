---
name: video-subtitles
description: Build and render animated video subtitles locally with HyperFrames. Use for entrance or exit motion, word highlights, and looping style previews.
---

# Animated Video Subtitles

- **Find a template**: When choosing a catalog style, search with `akb template search --category subtitle` and add style terms as needed. Fetch the chosen preset with `akb template get <name> --to <dir>` into a fresh folder and read its `template.md`. Use local styling when no catalog preset fits. Ask before substituting a preset the user named.
- **Apply a template**: Pass `--template <dir>` to the scaffold for both style review and export. Keep the package's local fonts and assets available to the renderer. See [template format](references/templates.md) for the motion hook.
- **Scaffold**: Generate an editable composition with [scripts/init.mjs](scripts/init.mjs). It reads the video size, frame rate, duration, and audio presence with FFprobe.

  ```sh
  node <skill-dir>/scripts/init.mjs --video source.mp4 --cues cues.json --css style.css --out subtitles.hf.html
  ```

- **Timing**: Supply UTF-8 WebVTT/SRT or JSON with a `segments` array. Each segment has `text`, `start_ms`, and `end_ms` in integer milliseconds on the source video clock. Optional `words` use the same fields in reading order. Add `speaker` or `lang` if a template uses them. A cue without usable word timing animates as a whole. For plain captions, use `video-subtitles-static`.
- **Complement, never echo**: When pairing captions with canvas graphics, let captions carry the full spoken line while the canvas shows focal keywords, numbers, structure, or visual proof instead of repeating the script verbatim; keep captions clear of player controls and platform safe zones.
- **Style**: For a custom style, use `--css` and override `.subtitle-layer`, `.subtitle-clip`, and `.cue`. Set `--subtitle-color`, `--subtitle-highlight`, `--subtitle-rise`, and `--subtitle-grow` there. Keep fonts local with relative `@font-face` URLs. Edit the generated GSAP timeline when the motion needs further changes.
- **Style review**: When an animated burn-in style is undecided, select the `subtitle-style` Preview if the Studio offers it. Generate three visibly different styles over the same 3–5 seconds with `--start` and `--duration`. Keep the video, CSS, and fonts in the task assets at the paths used by the compositions. Ask for a style choice before the final render.

  ```html
  <Set label="Subtitle styles">
  <Asset src="asset:subtitles/clear.html" label="Clear" frame="motion" loop />
  <Asset src="asset:subtitles/kinetic.html" label="Kinetic" frame="motion" loop />
  <Asset src="asset:subtitles/editorial.html" label="Editorial" frame="motion" loop />
  </Set>
  ```

  Declare `frame="motion"` on every preview. Use `loop` to animate closed Set tiles.

- **Export**: Regenerate the chosen style for the entire source without the sample range, using `--out index.html` in the render project. Carry over any timeline edits and compare the same source frames in the preview and exported MP4.

  ```sh
  npx --yes hyperframes@latest check
  npx --yes hyperframes@latest render --quality delivery --output final.mp4
  ```
