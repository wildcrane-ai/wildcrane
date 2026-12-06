---
name: Video Localization & Dubbing
names:
  zh: 视频本地化与配音
description:
  en: Localize finished videos into subtitled or dubbed versions with time-aligned captions and retained background audio.
  zh: 为成片制作其他语言的字幕版或配音版，对齐字幕时间并保留原有背景音。
needsArtifact: true
icon: video
category: audio-video
previews:
  config:
    icon: outline
    title: { en: "Task configuration", zh: "任务配置" }
    description: { en: "Confirm delivery mode, languages, caption rules, and voices before splitting captions.", zh: "切字幕前确认交付模式、语种、字幕规则与音色配置。" }
  video:
    icon: video
    title: { en: "Localized video", zh: "本地化成片" }
    description: { en: "Review timed captions on the source video first, then dubbed versions when requested.", zh: "先在原片上审阅字幕与时码，按需继续配音并审阅成片。" }
---

## Setup

Check FFmpeg, FFprobe, and AKB on the Runner. Check hosted audio access when the request includes dubbing.

## Planning

Use `config` and `video` for a new localization. Confirm the prefilled configuration before splitting captions. Confirm the subtitles on the source video and settle the delivery mode before any separation or dubbing call. Reuse confirmed work for revisions and reconfirm changed lines before resynthesizing them. See `$WILDCRANE_GUIDES_DIR/update-questions.md` for `--mode confirm`.

## Work

- **Tracks and captions**: Use [video audio localization](skills/video-audio-localization/SKILL.md) to select tracks, transcribe, split by speaker, and check caption wrapping.
- **Dubbing**: Reuse a clean background or separate the mix with AKB. Synthesize each approved line with its speaker's authorized reference.
- **Revisions**: Edit the SRT/WebVTT for caption changes and the audio list for dub changes. Regenerate the overlay with the [localization reference](references/localization.md). Never edit the generated HTML.
- **Rendering tools**: Use [static subtitles](skills/video-subtitles-static/SKILL.md) for overlays and [video overlay burn-in](skills/video-overlay-burn-in/SKILL.md) for styled exports.

## Land

Render the final MP4 and WebVTT from the approved captions and, for dubbed versions, the audio list. Burn in styled captions when requested. Update `video` with the downloads, save them in the requested destination or a subdirectory of the project folder, and record the paths.

## Previews

### config
Show a compact table of the prefilled [configuration](references/localization.md#task-configuration), highlighting assumptions that need review.

### video
Use one `<Asset>`. For multiple versions, match labels across `variants`, `captions`, and `overlay`. Review timing, split points, wrapping, and terminology on the source MP4 with the caption overlays. When dubbing is requested, update the same player with the background-only MP4 and per-language overlays with timed captions and segmented audio. Check translated speech, sync, and retained background. Include both sets of variants when requested.
