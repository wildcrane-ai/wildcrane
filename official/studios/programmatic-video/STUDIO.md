---
name: Programmatic Video
names:
  zh: 编程化视频
description:
  en: Produce programmatic videos — narrated talking-head explainers, screen walkthroughs with picture-in-picture, and real-UI software promos — with modular editing Skills, shot review, and live HyperFrames previews.
  zh: 用模块化剪辑 Skill 与可复用风格制作编程化视频，覆盖无脸口播、多段录屏与画中画圆框讲解、科普解说及软件宣传片。你把关风格、脚本与分镜，Agent 负责可随时返工的组装与渲染。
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
- **Existing project**: When an editable HyperFrames project already exists and the script is not rewritten from scratch, select `video` only and edit in place—skip `config` and `media`.
- **Single-flow screen demo**: When polishing supplied screen clips (including circular webcam or narration PiP) or capturing a clear single-flow walkthrough without multi-scene scripting, select `video` only and build directly with `screen-demo`—add `config` only if steps, privacy boundaries, or narration need upfront confirmation.
- **New video (or full rewrite)**: Select `media,video` by default; add `config` only to lock an open style direction, narration script and voice or rough-cut samples, or paid budget, and omit `media` only when no shot copy, media, or UI captures need pre-production review.
- **Confirmations**: Use `--mode confirm` per `$WILDCRANE_GUIDES_DIR/update-questions.md` to confirm `config` (when selected) before paid generation, full narration, or UI capture, and `media` (when selected) before composing `video`.

## Workflow

- **Style, media & editing craft**: Use [video-editing](skills/video-editing/SKILL.md) to pick or pair `video-style` Skills (or write a brief), source real media, apply visual and motion craft, adapt `9:16` safe zones, and add music or SFX.
- **Narration & captions (on demand)**: Use [segmented-tts](skills/segmented-tts/SKILL.md) for voice auditions and script-to-TTS, [speech-rough-cut](skills/speech-rough-cut/SKILL.md) for recorded-speech rough cuts and voice mastering, and [video-subtitles](skills/video-subtitles/SKILL.md), [video-subtitles-static](skills/video-subtitles-static/SKILL.md), or [video-overlay-burn-in](skills/video-overlay-burn-in/SKILL.md) for captions.
- **Real UI & screen demos (on demand)**: Use [screen-demo](skills/screen-demo/SKILL.md) to capture real web/desktop UI or polish multi-clip screen recordings and webcam PiP into standalone demos or embedded sub-compositions.
- **Shots & media (on demand)**: When `media` is selected, write `media/shots.yaml` per [shot panel format](references/media-panel.md); `buildPreviews` compiles `media/index.html` during `akb task validate`.
- **Video**: Build or edit the HyperFrames project in `video/` with [hyperframes](skills/hyperframes/SKILL.md) and [video-editing](skills/video-editing/SKILL.md). Keep `video/shots.yaml` matching `media/shots.yaml` (when used) and reuse approved audio and unchanged shots.

## Delivery

After `video` is approved, render and verify the MP4 locally per [hyperframes](skills/hyperframes/SKILL.md#verify-and-render), keeping rendered MP4, masters, and intermediates outside `video/`. Deliver the MP4 (plus the editable `video/` ZIP or WebVTT captions when requested) to the requested destination or a project subdirectory and record their paths.

## Previews

Write Previews for a non-technical creator in plain language—keep revisions, paths, tokens, and engineering notes under `<!-- agent -->` or working files.

### config

Show 3–4 short lines for **style**, **aspect ratio**, **audio**, and **estimated cost** (use `- [x]`/`- [ ]` checkboxes only for open choices; state zero for local-only work and unknown when prices are unavailable; never generate a static style frame `config/style-sample.png`). For narrated videos only, attach `<Asset src="asset:config/revised-script.md" label="Script" />` (localized label; proofread supplied scripts verbatim by default and flag factual issues separately) plus voice auditions or a 10–20 s rough-cut sample—never attach a shot list or beat table.

### media

Show `<Asset bundle="asset:media/" label="Shots and media" />` (localized `label`) in plain viewer-facing language to review shot order, pacing, copy or narration, and real media or UI captures before building `video`.

### video

Show only `<Asset src="asset:video/index.html" frame="motion" shots="asset:video/shots.yaml" />` matching `media/shots.yaml` (when used); never attach an MP4. Review visual style, pacing, motion craft, UI legibility, sound, caption sync, safe zones, and playback in live motion shots.
