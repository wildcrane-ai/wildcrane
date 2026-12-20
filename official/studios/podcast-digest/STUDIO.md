---
name: Podcast Digest
names:
  zh: 播客精读
description:
  en: Turn audio or video podcasts into a timestamped original-language transcript and an illustrated blog-style digest with a clear framework, editorial viewpoints, and open questions.
  zh: 把音频或视频播客整理成带时间戳的原语逐字稿，并交付一篇有框架、有观点、有问题、穿插视频关键截图的精读博客。
needsArtifact: true
category: writing
previews:
  digest:
    title:
      en: Digest blog
      zh: 精读博客
    description:
      en: Review the illustrated digest blog post (framework, video screenshots, viewpoints, and open questions) with its timestamped transcript.
      zh: 审阅带视频关键截图、清晰框架、延伸观点与思考问题的精读博客及原语逐字稿。
---

## Setup

- **Output language**: write the digest blog in the language requested by the user (default to the user's language); keep the transcript in the episode's original spoken language.
- **Acquisition preferences**: default to public, unauthenticated downloads via [reference acquisition](skills/reference-acquisition/SKILL.md). Studio config may save non-cookie preferences (such as `ego-browser` captions for digest-only work) after user confirmation, but never save cookies, browser-cookie flags, or credentials as an automatic site default.
- **Local tools**: require `yt-dlp` and `curl` for link acquisition, `ffmpeg` and `ffprobe` for audio extraction and video keyframe screenshots, and Runner access to `akb tool transcribe` when transcribing media.

## Planning

- **One episode per card**: handle one episode per card with the `digest` Preview; split multi-episode batches into a Group Task via `$WILDCRANE_GUIDES_DIR/add-task.md`.

## Workflow

- **Media acquisition**: use [reference acquisition](skills/reference-acquisition/SKILL.md) to download external media into the task's Asset folder. Follow [ingest and transcription](references/ingest-and-transcribe.md) for captions-only preferences, transcription, and stopping on the first login or permission block.
- **Transcription**: verify the episode version. Reuse a matching timestamped transcript or transcribe local media with `akb tool transcribe`, then spot-check timeline alignment, speaker attribution, and terminology. For a video digest, obtain local video if the user has supplied only a transcript.
- **Illustrated digest blog**: follow [digest format](references/digest-format.md) to write `digest.md` as a cohesive, framework-driven blog post that weaves verified video keyframe screenshots (`frames/*.jpg`, for video episodes) into the analysis, separates guest claims from editorial viewpoints, and raises sharp open questions for review. Revise or expand `digest.md` directly in response to reviewer feedback.

## Delivery

- **Save deliverables**: deliver the approved `digest.md`, `frames/` for video, and `transcript.vtt` to the requested destination or a subdirectory of the project folder, and record their paths. For downstream work requested by the user, pass the selected angle and these same files to the destination Studio.

## Previews

### digest

Lead with `<Asset src="asset:digest.md" label="精读博客" />`, with relative Markdown images `frames/*.jpg` embedded in the flow for video episodes. Place `<Asset src="asset:transcript.vtt" label="原语逐字稿" />` below when verified timecodes are available. State the source, known duration, and languages briefly so the reviewer can assess the framing, viewpoints, and open questions.
