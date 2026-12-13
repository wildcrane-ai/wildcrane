---
name: speech-rough-cut
description: Rough-cut recorded narration or talking-head speech by reviewing filler, retakes, stumbles, and pauses. Produce edited media and aligned source, transcript, and caption times for downstream editing.
---

# Speech rough cut

Use [the script and file contracts](references/rough-cut.md) for input, decisions, and outputs. Pass the same speech source to every step. Choose the audio stream first and extract a working source when it differs from the first audio stream.

1. Transcribe with `akb tool transcribe` in a Runner task and keep its JSON, including verbatim speech and word timings when available. Reuse an existing transcript for the same source.
2. Run `detect-silence.mjs` with the requested pause preset and margins. Use reliable word boundaries first. With segment-only timing, refine cut edges using FFmpeg `silencedetect` and local energy. Flag uncertain cuts inside a segment for listening and keep them in the plan until listening resolves the uncertainty.
3. Record each proposed keep or removal in `rough-cut.json` with its source range, category, and reason. Preserve meaning and natural phrasing when judging fillers, retakes, and stumbles. Leave doubtful ranges in place. Show the source for listening and the proposed decisions when the calling Studio asks for review. Apply the plan after any review required by the caller.
4. Run `validate-rough-cut.mjs` and `apply-cut.mjs`. The apply script uses short fades and defaults to an 80 Hz high-pass, light compression, and a −16 LUFS target. Save the edited media, bidirectional time map, remapped transcript JSON, and WebVTT separately from the source.
5. Listen to representative joins for clipped words or clicks. Check that the new captions match the edited speech. For video, check picture and speech sync at the joins.

Keep decisions and outputs scoped to speech and timing. Leave picture design, caption styling, and review flow with the caller.
