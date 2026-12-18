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
    description: { en: "Review the self-contained Style Skill rules, asset recipes, and coverage boundaries.", zh: "审阅自包含风格技能包的规则、素材方法与能力边界。" }
category: audio-video
featuredPreviews:
  - video
  - style-skill
---

## Setup

Use one or more reference video URLs or files (or search for matching references from a style direction). Pick a fresh unrelated topic and verification length automatically unless supplied. For an extension, also supply the Style Skill name or directory and new reference clips. Default to the reference aspect ratio and request language. Check FFmpeg and [HyperFrames](skills/hyperframes/SKILL.md). Follow [reference acquisition](skills/reference-acquisition/SKILL.md) for URLs and confirm a product UI source when needed.

## Planning

Keep the whole flow in one task and select `video,style-skill`. Ask only for missing reference videos (or an existing Skill when extending)—never ask the user for a blind-test topic or length.

## Work

- **Analyze**: [Sample and dissect the reference](references/reference.md) into `reference/excerpt.mp4`, focusing on new moves when extending a Skill.
- **Package**: [Build or extend one self-contained Style Skill](references/style-skill.md) with visual, motion, audio, and asset rules (using [real product UI](references/product-ui.md) for software).
- **Blind-test**: [Verify with an isolated subagent](references/style-skill.md#blind-test) given only the clean Skill and new brief to build one complete editable video in `verification/`. Compare against `reference/excerpt.mp4`, fix the Skill and re-test if defining cues break, and record verified moves and capability boundaries in `references/coverage.md` against its real scene IDs.

## Land

After approval, copy the approved editable blind-tested video (`verification/`) directly into `style-skill/<style-name>/examples/`, sync `references/coverage.md` to its real scene IDs, and verify the Skill is 100% self-contained. Deliver the clean Style Skill to the requested destination or a project subdirectory, and render and verify the MP4 with the bundled HyperFrames skill when delivery or showcase publishing requires a rendered video. Record all delivered paths.

## Previews

Show only finished review deliverables—omit intermediate assets and logs. Label each video in the task language with its role and topic (never use `Original`).

### video

Pair `reference/excerpt.mp4` and the editable blind-tested video (`verification/index.html`) in one motion `<Compare>` (with shots) per [Show the review](references/style-skill.md#show-the-review). Check visual identity, motion density, transitions, sound, and clean transfer to the new brief.

### style-skill

Show the self-contained Style Skill package per [Show the review](references/style-skill.md#show-the-review) (the approved `video` is packed into `examples/` at Land; do not duplicate the video here). Check transferable rules, asset recipes, coverage boundaries, and zero external reference or unbundled draft mentions.
