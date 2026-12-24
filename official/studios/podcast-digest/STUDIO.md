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
- **Link acquisition**: follow [reference acquisition](skills/reference-acquisition/SKILL.md). Studio config may save a user-confirmed non-cookie preference (such as reading built-in captions via browser automation for text-only digests).
- **Local tools**: require `ffmpeg`, `ffprobe`, and Runner access to `akb tool transcribe` (plus the tools in `reference acquisition` for external links).

## Planning

- **One episode per card**: handle one episode per card with the `digest` Preview; split multi-episode batches into a Group Task via `$WILDCRANE_GUIDES_DIR/add-task.md`.

## Workflow

- **Media acquisition**: follow [reference acquisition](skills/reference-acquisition/SKILL.md) for external links and [ingest and transcription](references/ingest-and-transcribe.md) for podcast-specific ingest and transcription.
- **Transcription**: verify the episode version. Read project media in place without copying it into task assets; reuse a matching timestamped transcript or transcribe directly with `akb tool transcribe`, then spot-check timeline alignment, speaker attribution, and terminology. For a video digest, obtain local video if the user has supplied only a transcript.
- **Illustrated digest blog**: follow [digest format](references/digest-format.md) to write `digest.md` as a cohesive, framework-driven blog post that weaves verified video keyframe screenshots (`frames/*.jpg`, for video episodes) into the analysis, separates guest claims from editorial viewpoints, and raises sharp open questions for review. Revise or expand `digest.md` directly in response to reviewer feedback.

## Delivery

- **Save deliverables**: deliver the approved `digest.md`, `frames/` for video, and `transcript.vtt` to the requested destination or a subdirectory of the project folder, and record their paths. For downstream work requested by the user, pass the selected angle and these same files to the destination Studio.

## Previews

### digest

Lead with `<Asset src="asset:digest.md" label="精读博客" />`, with relative Markdown images `frames/*.jpg` embedded in the flow for video episodes. Place `<Asset src="asset:transcript.vtt" label="原语逐字稿" />` below when verified timecodes are available, and attach local project media read-only with `<Asset src="project:<rel-path>" ... />` when useful for verification (no copying or 100 MB cap). State the source, known duration, and languages briefly so the reviewer can assess the framing, viewpoints, and open questions.
