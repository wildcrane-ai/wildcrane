---
name: Software promo video clone
names:
  zh: 软件宣传视频克隆
description:
  en: Recreate a software demo or launch film with your own product UI and brand. Get an editable HyperFrames project and MP4.
  zh: 用自己的产品界面和品牌素材复刻软件演示或发布片，交付可编辑的 HyperFrames 工程和 MP4。
needsArtifact: true
icon: video-clone
previews:
  config:
    icon: outline
    title: { en: "Task configuration", zh: "任务配置" }
    description: { en: "Confirm the reference, target product, and any UI source.", zh: "确认参考片、目标产品和所需界面来源。" }
  video:
    icon: video
    title: { en: "Video comparison", zh: "视频对照" }
    description: { en: "Review the shot breakdown and three keyframes, then compare the complete videos.", zh: "先审阅分段拆解和三个关键帧，再对照完整视频。" }
category: audio-video
maturity: experimental
---

## Planning

- **Split by reference**: Use one card per reference. Group multiple references using `$WILDCRANE_GUIDES_DIR/add-task.md`.
- **Review order**: Select `config,video`. Save and confirm `config` before drafting `video`, then save and confirm the shot breakdown and three keyframes before full production. Use `--mode confirm` (see `$WILDCRANE_GUIDES_DIR/update-questions.md`) and continue the dependent work in the confirming turn.

## Work

- **Reference**: Use [reference selection](skills/reference-selection/SKILL.md) when the reference is open, and [reference acquisition](skills/reference-acquisition/SKILL.md) to fetch links into one browser-playable `reference.mp4` shared across Previews (preserving timing and aspect ratio).
- **Pacing**: Use the reference for pacing, framing, motion, and sound cues, but prioritize the product story and readable holds—never force the reference runtime with fast-forwarding or rapid cuts.
- **Real UI**: Build showcase UI shots as real HTML/CSS/SVG components directly in the canvas (removing screenshot frames and conflicting CSS transitions); capture continuous interactions as headless 2× DPR, 60 fps recordings of the real product with browser UI hidden.
- **Narration**: Use an approved recording directly, or synthesize scripted narration with [segmented TTS](skills/segmented-tts/SKILL.md) and align it per [narration timing](references/video.md#narration-timing).
- **Production**: Build the editable composition in `recreation/` with [HyperFrames](skills/hyperframes/SKILL.md) per [video comparison](references/video.md).

## Land

After approval, follow [delivery](references/video.md#deliver) to render and verify the MP4 locally and hand it off with the editable project.

## Previews

### config

Show a playable reference Asset, the target product, and the source for any UI shots. Link the original when available. If the target is open, propose a suitable product in the confirmation question.

### video

Follow [video comparison](references/video.md).
