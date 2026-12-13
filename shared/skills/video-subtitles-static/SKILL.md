---
name: video-subtitles-static
description: Prepare static video subtitles locally as WebVTT or SRT captions, a live HTML overlay with catalog templates or custom CSS, or an MP4 with the reviewed overlay burned in.
---

# Static Video Subtitles

- **Source**: Keep the subtitle text and timing in one UTF-8 WebVTT or SRT file. Edit that file for timing or copy changes. Use `video-subtitles` for motion or word highlights.
- **Find a template**: When choosing a catalog style, search with `akb template search --category subtitle-static` and add style terms as needed. Fetch the chosen template with `akb template get <name> --to <dir>` into a fresh folder and read its `template.md`. Use local `--css` styling when no catalog template fits. Ask before substituting a template the user named.
- **Apply a template**: Pass `--template <dir>` to [scripts/to-overlay.mjs](scripts/to-overlay.mjs) (mutually exclusive with `--css`). Keep the fetched template folder beside the overlay HTML so preview and burn-in resolve its stylesheet and local fonts. See [template format](references/templates.md) for the package contract.
- **Soft captions**: Deliver the sidecar with the original video and bind it with `captions` for a timecoded preview.

  ```html
  <Asset src="asset:source.mp4" captions="asset:subtitles.vtt" label="Subtitles" />
  ```

- **Overlay**: Generate a timed HTML layer using [scripts/to-overlay.mjs](scripts/to-overlay.mjs). Regenerate after caption edits. Pass `--template` or `--css` for styling.

  ```sh
  node <skill-dir>/scripts/to-overlay.mjs --input subtitles.vtt --out subtitles.html [--audio-manifest audio.json] [--template ./template | --css style.css]
  ```

  The optional manifest is a JSON array of `{ "src": "audio/line.mp3", "start": 1.25, "end": 3.5 }` entries. Paths are relative to the manifest. Times are in seconds. Optional `volume` is 0–1 (default 1). Optional `offset` is the start position in the audio file (default 0).

  Review with `<Asset src="asset:source.mp4" overlay="asset:subtitles.html" label="Subtitles" />`. Use the Studio's `video-overlay-burn-in` skill for visual export and mix approved audio locally. Compare the preview and export at cue boundaries.
- **Existing HyperFrames project**: Add a plain timed text track before the project's final render to export in one pass.
