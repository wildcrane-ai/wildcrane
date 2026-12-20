---
name: Programmatic Video
names:
  zh: 编程化视频
description:
  en: Produce programmatic videos — from narrated explainers to real-UI software promos — with reusable video-style Skills, collaborative scripts, per-shot media review, and editable HyperFrames previews.
  zh: 用可复用的视频风格 Skill 或自定义简报制作编程化视频，覆盖无脸口播、科普解说与真实界面软件宣传片。你把关风格、脚本与分镜，Agent 负责可随时返工的 HyperFrames 组装与渲染。
needsArtifact: true
buildPreviews: node scripts/build-previews.mjs
previews:
  config:
    title:
      en: Script and style
      zh: 脚本与风格
    description:
      en: Confirm style direction, aspect ratio, narration script and voice (when narrated), or paid budget.
      zh: 确认风格方案、画幅、口播稿与音色（含口播时）或付费预算。
  media:
    title:
      en: Shots and media
      zh: 逐镜分镜与素材
    description:
      en: Review the shot-by-shot storyboard, selected media or UI captures, and inline audio when narrated.
      zh: 逐镜审阅分镜文案、选定素材或真实界面采集，口播视频支持单句试听。
  video:
    title:
      en: Video
      zh: 成片
    description:
      en: Review the live playable HyperFrames composition.
      zh: 审阅可播放的实时 HyperFrames 成片。
category: audio-video
featuredPreviews:
  - config
  - media
  - video
---

## Setup

Require Node.js 22.19+, FFmpeg, FFprobe, local headless Chromium, and AKB.

## Planning

- **Scope**: Keep one video per card; split batches into a Group Task per `$WILDCRANE_GUIDES_DIR/add-task.md`.
- **Existing HyperFrames video**: When an editable HyperFrames project already exists and the script is not being rewritten from scratch, select `video` only and edit the existing project directly—skip `config` and `media`.
- **New video (or full script rewrite)**: Select `media,video` by default; add `config` only to lock an open style direction, narration script and voice samples, or paid budget, and omit `media` only when no shot copy, media, or UI captures need pre-production review.
- **Confirmations**: Use `--mode confirm` per `$WILDCRANE_GUIDES_DIR/update-questions.md` to confirm `config` (when selected) before paid generation, full narration, or UI capture, and `media` (when selected) before composing `video`.

## Workflow

- **Style (on demand)**: Follow [style selection](references/style.md) for a new video or style change to load one or more `video-style` Skills (catalog or supplied) or write a style brief.
- **Configuration (on demand)**: Load [configuration review](references/config.md) when `config` is selected to lock style direction, paid budget, or narration script and voice samples.
- **Narration (on demand)**: Load [narration and subtitles](references/narration.md) only for voiced videos.
- **Real product UI (on demand)**: Load [real product UI](references/product-ui.md) only when demonstrating software UI.
- **Shots and media (on demand)**: When `media` is selected, follow [shot media review](references/media.md) to write `media/shots.yaml` and source real media or UI captures; `buildPreviews` compiles `media/index.html` during `akb task validate`.
- **Video**: Build or edit the HyperFrames project in `video/` with [HyperFrames](skills/hyperframes/SKILL.md) per [video production](references/video.md). When editing an existing project without `media`, modify it directly and update `video/shots.yaml` in place; reuse approved audio and unchanged shots.

## Delivery

After `video` is approved, render and verify the MP4 locally per [video production](references/video.md#delivery). Deliver the MP4 (plus the editable `video/` ZIP or captions when requested) to the requested destination or a project subdirectory and record their paths.

## Previews

Write Previews for a non-technical creator in plain language—keep revisions, paths, tokens, and engineering notes under `<!-- agent -->` or working files.

### config

Show 3–4 short lines for style, aspect ratio, audio, and estimated cost per [configuration review](references/config.md)—no static style frame (`config/style-sample.png`). Include `<Asset src="asset:config/revised-script.md" />` and voice samples only when narrated; never attach a shot list or beat table.

### media

Show `<Asset bundle="asset:media/" label="Shots and media" />` (localized `label`) in plain viewer-facing language to review shot order, pacing, copy or narration, and real media or UI captures before building `video`.

### video

Show only `<Asset src="asset:video/index.html" frame="motion" shots="asset:video/shots.yaml" />` matching `media/shots.yaml` (when used); never attach an MP4. Review visual style, pacing, motion craft, UI legibility, sound, caption sync, safe zones, and playback in live motion shots.
