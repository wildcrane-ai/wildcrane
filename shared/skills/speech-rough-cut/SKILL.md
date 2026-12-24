---
name: speech-rough-cut
description: Rough-cut recorded narration or talking-head speech by reviewing filler, retakes, stumbles, and pauses. Produce edited media and aligned source, transcript, and caption times for downstream editing.
---

# Speech rough cut

Use [the script and file contracts](references/rough-cut.md) for input, decisions, and outputs. Pass the same speech source to every step. Choose the audio stream first and extract a working source when it differs from the first audio stream.

1. Reuse an existing transcript or run `akb tool transcribe <media> --out <transcript.json>` ($0.00517/min, billed by the second) after cost approval, keeping verbatim speech and word timings when available.
2. Run `detect-silence.mjs` with the `natural` pause preset by default unless asked for a tighter cut. Use reliable word boundaries first. With segment-only timing, refine cut edges using FFmpeg `silencedetect` and local energy. Flag uncertain cuts inside a segment for listening and keep them in the plan until listening resolves the uncertainty.
3. Record each proposed keep or removal in `rough-cut.json` with its source range, category, and reason. Preserve meaning and natural phrasing when judging fillers, retakes, and stumbles. Leave doubtful ranges in place. When the calling Studio reviews cuts before locking the full track, share a representative 10–20 s edited and denoised sample and apply the full plan only after confirmation.
4. Run `validate-rough-cut.mjs` and `apply-cut.mjs` (use `--no-normalize` when chaining `enhance-voice.mjs`). Save the edited media, bidirectional time map, remapped transcript JSON, and WebVTT separately from the source.
5. To denoise, master, and sample-lock a WAV/MP4 master plus compressed `.m4a` preview track to `time-map.json` (keeping `edited.transcript.json` and `edited.vtt` aligned), run `scripts/enhance-voice.mjs` (`--no-denoise` when already studio-clean; pass edited `.mp4` for both `--input` and `--out` on screen recordings to retain picture sync).
6. Listen to representative joins for clipped words or clicks. Check that the new captions match the edited speech. For video, check picture and speech sync at the joins.

Keep decisions and outputs scoped to speech and timing. Leave picture design, caption styling, and review flow with the caller.
