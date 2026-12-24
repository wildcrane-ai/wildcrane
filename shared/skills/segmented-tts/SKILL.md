---
name: segmented-tts
description: Generate and revise scripted narration by shot or semantic block. Reuse unchanged clips, control pauses, and assemble narration audio, shot timings, and optional captions.
---

# Segmented TTS

- **Voice auditions**: Pass the catalog `id` to `--voice` (quote IDs with spaces). Run `akb tool tts --list-voices`, match `language` and `styleTags`, and download up to three free `standard` public samples (`akb tool tts --sample --voice "<id>" --out <file>`) without approval; report unavailable samples without falling back to paid synthesis, and label them as fixed public readings. Synthesize a 5–8 s live opening clip (`akb tool tts --voice "<id>" --tier standard --out <file> "<excerpt>"`) only for an authorized voice clone (`--ref <audio> --language <code>`, 5–30 s ≤ 5 MiB) or when explicitly requested after cost approval. Never recommend robotic local OS speech (`say`) unless asked for zero-cost offline draft audio.
- **Segment**: Split by shot or semantic block rather than synthesizing a whole script in one pass. Keep complete thoughts together even across fast cuts, and split over-limit text at natural breaks.
- **Synthesize**: Generate one clip per segment with `akb tool tts` (or the caller's tool). Regenerate only segments whose text changed; reuse clips when only order or pauses change.
- **Transcribe (optional)**: Skip transcription when clip duration alone sets shot timing. Run `akb tool transcribe` per segment only when captions, word timings, or intra-segment beats are needed, and rerun only changed segments.
- **Assemble**: Run [assemble.mjs](scripts/assemble.mjs) after edits to trim edge silence, normalize levels (~−16 LUFS) with short fades, apply pauses, and output `narration.wav`, `shots.yaml`, plus shifted `transcript.json` and `captions.vtt` when transcripts are provided. Keep `narration.wav` as master outside the live preview project and transcode a compressed preview track (e.g., `.m4a`) without shifting timing.

  ```sh
  node <skill-dir>/scripts/assemble.mjs --manifest segments.json --out-dir out
  ```

  `segments.json` is an array of `{ id, audio, lead?, tail?, transcript?, name?, notes? }` (paths relative to the manifest; `lead` and `tail` in seconds, default `0`).
