---
name: segmented-tts
description: Generate and revise scripted narration by shot or semantic block. Reuse unchanged clips, control pauses, and assemble narration audio, shot timings, and optional captions.
---

# Segmented TTS

- **Segment**: Split by shot or semantic block rather than synthesizing a whole script in one pass. Keep complete thoughts together even across fast cuts, and split over-limit text at natural breaks.
- **Synthesize**: Generate one clip per segment with `akb tool tts` (or the caller's tool). Regenerate only segments whose text changed; reuse clips when only order or pauses change.
- **Transcribe (optional)**: Skip transcription when clip duration alone sets shot timing. Run `akb tool transcribe` per segment only when captions, word timings, or intra-segment beats are needed, and rerun only changed segments.
- **Assemble**: Run [assemble.mjs](scripts/assemble.mjs) after edits to trim edge silence, normalize levels (~−16 LUFS) with short fades, apply pauses, and output `narration.wav`, `shots.yaml`, plus shifted `transcript.json` and `captions.vtt` when transcripts are provided.

  ```sh
  node <skill-dir>/scripts/assemble.mjs --manifest segments.json --out-dir out
  ```

  `segments.json` is an array of `{ id, audio, lead?, tail?, transcript?, name?, notes? }` (paths relative to the manifest; `lead` and `tail` in seconds, default `0`).
