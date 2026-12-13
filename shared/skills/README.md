# Shared Skills

Canonical sources for skills reused across Studios.

- **Pack**: Official Studios list the skills they use in the `scripts.prepack` command in `package.json`. [Official Studio packaging](../../official/README.md)
- **Video**: Use `video-audio-localization` for audio streams and dubbing, `video-subtitles` for animation, `video-subtitles-static` for sidecars and HTML overlays, and `video-overlay-burn-in` to export static overlays. Keep the two `scripts/captions.mjs` parsers identical. Studios that review animation styles can register `subtitle-style` in `STUDIO.md`.
- **Narration**: Use [segmented-tts](segmented-tts/SKILL.md) for scripted narration by shot or semantic block.
- **UI mockup**: After changing the checker or preview renderer, install CLI dependencies and regenerate the shared script from the repository root:

  ```sh
  node cli/scripts/build-mockup-check.mjs shared/skills/ui-mockup/scripts/check-mockup.mjs
  ```
