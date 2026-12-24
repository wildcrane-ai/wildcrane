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
  skill-brief:
    title: { en: "Skill brief", zh: "技能简报" }
    description: { en: "Scan the Skill's positioning, covered moves, boundaries, dependencies, and file list—or plain-language change summary.", zh: "速览技能包的定位、覆盖招式、边界、依赖与文件清单，或已有技能包的改动简报。" }
category: audio-video
featuredPreviews:
  - video
  - skill-brief
---

## Setup

Supply reference video URLs or files (or a style direction), or an existing Style Skill to revise or extend (with new reference clips). Default to the reference aspect ratio, request language, and an auto-picked unrelated blind-test topic and length. When `video` is selected, check FFmpeg, [HyperFrames](skills/hyperframes/SKILL.md), [reference acquisition](skills/reference-acquisition/SKILL.md) for URLs, and a product UI source when needed.

## Planning

Keep the flow in one task; ask only for missing reference videos or an existing Skill, never a blind-test topic or length.

- **New or extended Skill**: Select `video,skill-brief` when creating a Skill or changing reference clips, visuals, or motion.
- **Minor Skill edit**: Select `skill-brief` only for rule, wording, or metadata edits to an existing Skill that do not change transfer results.

## Workflow

- **Analyze**: When `video` is selected, [sample and dissect the reference](references/reference.md) in place—referencing a short project clip directly via `project:<rel-path>` or extracting `reference/excerpt.mp4` from longer footage—focusing on new moves when extending.
- **Package**: [Build, extend, or revise one Style Skill](references/style-skill.md)—composable by default, standalone only when one style carries a full video—with visual, motion, audio, and asset rules (using [real product UI](references/product-ui.md) for software).
- **Blind-test**: When `video` is selected, [verify with an isolated subagent](references/style-skill.md#blind-test) given only the clean Skill (plus a companion Skill when composable) and a new brief to build `verification/`, fix the Skill against `reference/excerpt.mp4` if defining cues break, and record verified moves and boundaries in `references/coverage.md` against real scene IDs.

## Delivery

After approval, pack `verification/` into `style-skill/<style-name>/examples/` if `video` ran (keeping still-relevant prior examples in `examples/<name>/` subfolders when extending), or keep existing `examples/` intact. Sync `SKILL.md` and `references/coverage.md` to all examples' real scene IDs, verify the Skill package is offline-complete, and deliver it to the requested destination or a project subdirectory (rendering and verifying an MP4 with HyperFrames only when delivery or showcase publishing requires one). Record all delivered paths.

## Previews

Show only finished review deliverables—omit intermediate assets and logs. Label each video in the task language with its role and topic (never use `Original`).

### video

Pair the reference clip (`project:<rel-path>` for an uncut short project file, or `asset:reference/excerpt.mp4`) and the editable blind-tested video (`verification/index.html`) in one motion `<Compare>` (with shots) per [Show the review](references/style-skill.md#show-the-review). Check visual identity, motion density, transitions, sound, and clean transfer to the new brief.

### skill-brief

Present a scannable human-facing brief per [Show the review](references/style-skill.md#show-the-review)—never show raw `SKILL.md`, `references/*.md`, or `.diff` files (pack any approved `video` into `examples/` at Land). Check positioning, covered moves, explicit boundaries, external dependencies, and (for minor edits) concise change takeaways.
