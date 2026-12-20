---
name: Video Style Clone
names:
  zh: 视频风格克隆
description:
  en: Turn reference videos into a reusable video Style Skill and verify transfer with an isolated blind-test clip.
  zh: 从参考视频提炼通用的视频风格技能包，并用新主题的隔离盲测成片验证迁移效果。
needsArtifact: true
previews:
  video:
    title: { en: "Style comparison", zh: "风格对照" }
    description: { en: "Compare the reference excerpt and blind-tested video side by side for framing, motion, pacing, and sound.", zh: "同步对照参考原片摘录与盲测成片的构图、运镜、节奏和声音。" }
  style-skill:
    title: { en: "Style Skill", zh: "风格技能包" }
    description: { en: "Review the Style Skill rules, asset recipes, and coverage boundaries.", zh: "审阅风格技能包的规则、素材方法与能力边界。" }
category: audio-video
featuredPreviews:
  - video
  - style-skill
---

## Setup

Supply reference video URLs or files (or a style direction), or an existing Style Skill to revise or extend (with new reference clips). Default to the reference aspect ratio, request language, and an auto-picked unrelated blind-test topic and length. When `video` is selected, check FFmpeg, [HyperFrames](skills/hyperframes/SKILL.md), [reference acquisition](skills/reference-acquisition/SKILL.md) for URLs, and a product UI source when needed.

## Planning

Keep the flow in one task; ask only for missing reference videos or an existing Skill, never a blind-test topic or length.

- **New or extended Skill**: Select `video,style-skill` when creating a Skill or changing reference clips, visuals, or motion.
- **Minor Skill edit**: Select `style-skill` only for rule, wording, or metadata edits to an existing Skill that do not change transfer results.

## Workflow

- **Analyze**: When `video` is selected, [sample and dissect the reference](references/reference.md) into `reference/excerpt.mp4`, focusing on new moves when extending.
- **Package**: [Build, extend, or revise one Style Skill](references/style-skill.md)—composable by default, standalone only when one style carries a full video—with visual, motion, audio, and asset rules (using [real product UI](references/product-ui.md) for software).
- **Blind-test**: When `video` is selected, [verify with an isolated subagent](references/style-skill.md#blind-test) given only the clean Skill (plus a companion Skill when composable) and a new brief to build `verification/`, fix the Skill against `reference/excerpt.mp4` if defining cues break, and record verified moves and boundaries in `references/coverage.md` against real scene IDs.

## Delivery

After approval, pack `verification/` into `style-skill/<style-name>/examples/` if `video` ran (keeping still-relevant prior examples in `examples/<name>/` subfolders when extending), or keep existing `examples/` intact. Sync `SKILL.md` and `references/coverage.md` to all examples' real scene IDs, verify the Skill package is offline-complete, and deliver it to the requested destination or a project subdirectory (rendering and verifying an MP4 with HyperFrames only when delivery or showcase publishing requires one). Record all delivered paths.

## Previews

Show only finished review deliverables—omit intermediate assets and logs. Label each video in the task language with its role and topic (never use `Original`).

### video

Pair `reference/excerpt.mp4` and the editable blind-tested video (`verification/index.html`) in one motion `<Compare>` (with shots) per [Show the review](references/style-skill.md#show-the-review). Check visual identity, motion density, transitions, sound, and clean transfer to the new brief.

### style-skill

Show the Style Skill package per [Show the review](references/style-skill.md#show-the-review) (pack any approved `video` into `examples/` at Land rather than duplicating it here). Check scope, transferable rules, asset recipes, coverage boundaries, and zero external reference or unbundled draft mentions.
