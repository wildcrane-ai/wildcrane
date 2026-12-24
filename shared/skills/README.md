# Shared Skills

Canonical sources for skills reused across Studios.

- **Pack**: Official Studios list the skills they use in the `scripts.prepack` command in `package.json`. [Official Studio packaging](../../official/README.md)
- **Video**: Use [video-editing](video-editing/SKILL.md) for style-Skill selection/pairing, media sourcing, motion craft, `9:16` safe zones, and music/SFX; `video-audio-localization` for audio streams and dubbing; `video-subtitles` for animation; `video-subtitles-static` for sidecars and HTML overlays; and `video-overlay-burn-in` to export static overlays. Keep the two `scripts/captions.mjs` parsers identical. Studios that review animation styles can register `subtitle-style` in `STUDIO.md`.
- **Screen demo**: Use [screen-demo](screen-demo/SKILL.md) to capture web or macOS UI walkthroughs with pointer/keystroke telemetry and compile them into standalone or embedded HyperFrames compositions.
- **Narration**: Use [segmented-tts](segmented-tts/SKILL.md) for voice auditions and scripted narration, and [speech-rough-cut](speech-rough-cut/SKILL.md) for recorded-speech rough cuts and sample-locked voice mastering.
- **Social publishing**: Use [social-publish](social-publish/SKILL.md) to build channel publishing packs and ask for user-controlled publishing options during Review (recommending manual publish first; never auto-publishing).
- **UI mockup**: After changing the checker or preview renderer, install CLI dependencies and regenerate the shared script from the repository root:

  ```sh
  node cli/scripts/build-mockup-check.mjs shared/skills/ui-mockup/scripts/check-mockup.mjs
  ```
