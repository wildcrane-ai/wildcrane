---
name: Video clone
names:
  zh: 视频克隆
description:
  en: Recreate a reference as a complete editable video project and rendered MP4.
  zh: 根据参考原片制作完整的可编辑视频工程和 MP4 成片。
needsArtifact: true
icon: video-clone
previews:
  format:
    icon: storyboard
    title:
      en: Breakdown and estimate
      zh: 节奏拆解与费用
    description:
      en: Review the source beats, proposed subject and design, and estimated generation costs.
      zh: 分段审阅原片节奏，并确认主题、设计方案和预计生成费用。
  video:
    icon: video
    title:
      en: Video
      zh: 成片
    description:
      en: Compare the rendered recreation with the complete reference video.
      zh: 对照完整原片审阅复刻成片。
category: audio-video
---

## Planning

- **Split by reference**: Keep one reference video on one card. For multiple references, follow `$WILDCRANE_GUIDES_DIR/add-task.md` to create a group with one child card per video.
- Select `format,video` and prepare `format` first. Use `--mode confirm` for the breakdown, subject and design direction, and any estimated generation cost (see `$WILDCRANE_GUIDES_DIR/update-questions.md`). Wait for confirmation before starting production or paid generation.

## Work

- **Reference**: Use a playable video from the task's Asset folder. Follow the [reference acquisition skill](skills/reference-acquisition/SKILL.md) for a supplied link or delegated search. Ask for the source if none is available.
- **Production** preserves the reference's pacing, shot sequence and motion techniques. Combine live action, talking heads, generated media, HyperFrames animation and HTML overlays as needed.
  - Follow the user's brief. Use supplied or original copy and media, and adapt the design to any supplied brand.
  - If the brief leaves the subject open, choose a new subject that fits the reference's visual style and mood. For product or brand videos, invent a plausible brand in a different product or industry category.
  - Make the recreation visually distinct through its palette, typography and key visual details.
- **Revisions**: Reuse accepted assets. Update the affected parts of the project, re-render the MP4 and refresh the video comparison.

## Land

Publish the approved editable project to the template catalog and deliver the rendered MP4 from the task's Asset folder or the requested destination. Follow the [video delivery guide](references/video.md) and record the template name, download command and MP4 path.

## Previews

### format

Follow the [breakdown guide](references/format.md). Show the source in one video `<Asset>` with `format.yaml` for segment playback and notes.

### video

Follow the [video guide](references/video.md). Show the full source and rendered MP4 in one video `<Compare>`.
