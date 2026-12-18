---
title:
  en: Script and style review
  zh: 脚本与风格审阅
---

# Script and style review

Use `config` only to lock an open [style direction](style.md), narration script and voice samples, or paid budget before paid generation, full narration, or UI capture. Omit `config` (select `media,video`) when a `video-style` Skill is already chosen, the video is non-narrated, and extra paid spend is zero. Write `config` so a non-technical creator can scan it in three seconds.

- **No static style frame**: Never generate `config/style-sample.png` or a static poster mockup; review visual style and pacing directly in `media` and live motion shots in `video`.
- **3–4 plain lines**: List **style**, **aspect ratio**, **audio**, and **estimated cost** in plain words—use Markdown checkboxes (`- [x]` recommended, `- [ ]` available) only for open choices, and one concise line per item once locked. Omit engineering details (revisions, commits, paths, tokens, pixel specs, engines, or internal IDs); keep reproducibility notes under `<!-- agent -->` or working files, mentioning UI access in one plain line only if user recordings or access are needed.
- **Narration (narrated videos only)**: Follow [narration and subtitles](narration.md#auditions-and-rough-cut-samples) for voice samples, and save the proofread or drafted script to `config/revised-script.md` shown as `<Asset src="asset:config/revised-script.md" label="Script" />` (localized label). Fix supplied scripts verbatim by default (typos, slips, proper nouns, punctuation; flag factual issues separately) and omit diffs unless workspace rules require them. Skip voice samples and `revised-script.md` for non-narrated videos—never attach a shot list or beat table.
- **Estimated cost**: One plain line estimating Cloud spend (TTS, transcription, images, music); state zero for local-only work and unknown when prices are unavailable.

Confirm `config` (`--mode confirm`) before full narration, UI capture, or unapproved paid tools per `$WILDCRANE_GUIDES_DIR/update-questions.md`.
