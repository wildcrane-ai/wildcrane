---
name: Faceless Talking-Head
names:
  zh: 无脸口播
description:
  en: Turn a recording or script into a subtitled faceless video with voice audition, per-shot media review, and live HyperFrames preview.
  zh: 将录音或文稿做成带字幕的无脸口播视频，先打样定音色与基调，再逐镜审阅素材，最后验收成片。
needsArtifact: true
buildPreviews: node scripts/build-previews.mjs
previews:
  config:
    title:
      en: Narration and style
      zh: 口播与基调
    description:
      en: Review the script, short voice auditions, one visual sample, prefilled options, and cost estimate.
      zh: 审阅口播稿、短音色试听、一张基调样帧、预填配置项和费用估算。
  media:
    title:
      en: Shot media
      zh: 逐镜素材
    description:
      en: Review the continuous shot-by-shot script and media panel with per-shot audio playback.
      zh: 在连续口播分镜面板中逐镜审阅选定素材与对应文字稿，并支持单句试听。
  video:
    title:
      en: Video
      zh: 成片
    description:
      en: Review the live HyperFrames composition with approved audio and shot media.
      zh: 基于已确认的音频和素材审阅实时 HyperFrames 成片。
category: audio-video
featuredPreviews:
  - config
  - media
  - video
---

## Setup

Require Node.js 22.19+, FFmpeg, FFprobe, local headless Chromium, and AKB.

## Planning

- **Scope**: Keep one video per card. For batches, follow `$WILDCRANE_GUIDES_DIR/add-task.md` for Group Tasks.
- **Previews**: Select `config,media,video` when script review, voice selection, rough-cut confirmation, style alignment, or paid tool approval is needed. Select `media,video` only when the script, audio, and visual direction are already locked and no paid generation needs approval.
- **Confirmations**: Use `--mode confirm` per `$WILDCRANE_GUIDES_DIR/update-questions.md` to lock `config` before synthesizing full narration and preparing `media`, and to confirm `media` before composing `video`.

## Workflow

- **Configuration and audition**: Follow the [configuration guide](references/config.md) to proofread the script, prepare a style frame and audio samples, and estimate the full-run cost. For script-to-TTS, use free AKB voice samples by default.
- **Narration**: After `config` is confirmed, lock the full audio track and timings using the [audio guide](references/audio.md).
- **Shot media**: Split the locked audio into contiguous shots, decide which shots need external media, source or construct those assets, and write `media/shots.yaml` per the [media guide](references/media.md). `buildPreviews` compiles `media/index.html` automatically during `akb task validate`.
- **Video production**: Design per-shot layout, animation, and smooth transitions in [HyperFrames](skills/hyperframes/SKILL.md) using the [visual guide](references/visuals.md). Reuse approved audio and unchanged shots on revisions.

## Delivery

After `video` is approved, render and verify the MP4 locally per the [visual guide](references/visuals.md). Attach it in `video`, copy it and any requested extras to the requested destination or a project subdirectory, and record the delivery path.

## Previews

### config

Show one visual style frame, voice auditions or a rough-cut clip, prefilled options, the script as a Markdown `<Asset>`, and the full-run cost estimate. Follow the [configuration guide](references/config.md) for presentation.

### media

Show the compiled shot media panel with `<Asset bundle="asset:media/" label="Shot media" />` (localize `label` to the task language). Review media choices in the context of the locked narration. Review layout, animation, and transitions in `video`.

### video

Use a HyperFrames `<Asset frame="motion">` with shot markers matching `media/shots.yaml`. Review visual presentation, motion, transitions, caption sync, safe zones, and playback.
