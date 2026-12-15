---
name: Video Style Clone
names:
  zh: 视频风格克隆
description:
  en: Turn a narrated, software demo, or mixed reference video into an editable HyperFrames pilot and a reusable Style Skill.
  zh: 从口播、软件演示或混合型参考视频提炼视听风格，用可编辑的 HyperFrames 短片验证，并交付可复用的风格技能包。
needsArtifact: true
previews:
  video:
    title: { en: "Style comparison", zh: "风格对照" }
    description: { en: "Compare the reference and original pilot for framing, motion, pacing, and sound.", zh: "对照参考原片与原创主样片的构图、运镜、节奏和声音。" }
  style-skill:
    title: { en: "Style Skill", zh: "风格技能包" }
    description: { en: "Review transferable style rules, asset recipes, and a portability verification video on a new topic or product.", zh: "审阅可复用的风格规则、素材方法和新主题或新产品的迁移验证片。" }
category: audio-video
featuredPreviews:
  - video
  - style-skill
---

## Setup

Use a reference video URL or file and an original topic or product brief. For an extension, provide the Style Skill directory and either new reference time ranges or new clips. Default to the reference aspect ratio and request language. Check FFmpeg and [HyperFrames](skills/hyperframes/SKILL.md). Follow [reference acquisition](skills/reference-acquisition/SKILL.md) for URLs and confirm a usable product UI source when needed.

## Planning

Keep the pilot and its Style Skill in one task. Select `video,style-skill`. Ask for missing required inputs when the choice has not been delegated.

## Work

- **Sample** [Choose reference shots](references/pilot.md) by duration and the brief, or focus on new moves when extending a Style Skill.
- **Validate** Match the sampled visual, motion and sound cues in an original, editable HyperFrames pilot. Use [real UI components or continuous capture](references/product-ui.md) for software workflows.
- **Package** [Build or extend one Style Skill](references/style-skill.md). Document verified moves and coverage limits, then test reuse on a new topic or product.

## Land

After approval, render and verify the pilot MP4 with the bundled HyperFrames skill. Deliver it with the editable project and Style Skill to the requested destination or a project subdirectory. Record the paths.

## Previews

Show only finished review deliverables—omit intermediate assets and logs. Label each video in the task language with its role and topic.

### video

Pair the reference and editable pilot in one motion Compare. Check visual identity, pacing, transitions and sound.

### style-skill

Show the Skill, reusable references, and playable portability verification video. Check pilot-grade transfer to original staging and, for software, a new product workflow.
