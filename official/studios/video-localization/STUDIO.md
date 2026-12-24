---
name: Video Localization & Dubbing
names:
  zh: 视频本地化与配音
description:
  en: Localize finished videos into subtitled or dubbed versions with time-aligned captions and retained background audio.
  zh: 为成片制作其他语言的字幕版或配音版，对齐字幕时间并保留原有背景音。
needsArtifact: true
category: audio-video
previews:
  config:
    title: {en: "Task configuration", zh: "任务配置"}
    description: {en: "Review delivery choices and subtitle appearance before splitting captions.", zh: "切分字幕前确认交付选项与字幕样式。"}
  video:
    title: {en: "Localized video", zh: "本地化成片"}
    description: {en: "Review timed captions on the source video first, then dubbed versions when requested.", zh: "先在原片上审阅字幕与时码，按需继续配音并审阅成片。"}
---

## Setup

Check FFmpeg, FFprobe, AKB, and Playwright Chromium on the Runner. Check hosted audio access when the request includes dubbing.

## Planning

- **New or reconfigured localization**: Select `config,video` and confirm `config` before splitting captions.
- **Caption or dub revisions**: For an existing localization keeping its subtitle style, target languages, and delivery mode, select `video` only and refresh it directly.
- **Dubbing gate**: Confirm subtitles and delivery mode before separating audio or dubbing, and reconfirm changed lines before resynthesizing; see `$WILDCRANE_GUIDES_DIR/update-questions.md` for `--mode confirm`.

## Workflow

- **Tracks and captions**: Use [video audio localization](skills/video-audio-localization/SKILL.md) to select tracks, transcribe, split by speaker, and check caption wrapping.
- **Dubbing**: Reuse a clean background or separate the mix with AKB. Synthesize each approved line with its speaker's authorized reference.
- **Revisions**: Edit the SRT/WebVTT for caption changes and the audio list for dub changes. Regenerate the overlay with the [localization reference](references/localization.md). Never edit the generated HTML.
- **Rendering tools**: Use [static subtitles](skills/video-subtitles-static/SKILL.md) for overlays and [video overlay burn-in](skills/video-overlay-burn-in/SKILL.md) for styled exports.

## Delivery

Render the final MP4 and selected caption outputs from the approved captions and, for dubbed versions, the audio list. Update `video` with the downloads, save them in the requested destination or a subdirectory of the project folder, and record the paths.

## Previews

### config
Start `config` with a subtitle style `<Asset>` rendered on a source frame. Follow it with only the prefilled Markdown checkbox groups in the [configuration reference](references/localization.md#task-configuration).

### video
Use one `<Asset>`. For multiple versions, match labels across `variants`, `captions`, and `overlay`. Reference source videos in the project directory read-only via `project:<rel-path>` (no copying into task assets or 100 MB cap; Runner streams large or non-native formats on demand) with `asset:` captions and overlays to review timing, split points, wrapping, and terminology. When dubbing is requested, update the same player with the background-only MP4 and per-language overlays with timed captions and segmented audio. Check translated speech, sync, and retained background. Include both sets of variants when requested.
