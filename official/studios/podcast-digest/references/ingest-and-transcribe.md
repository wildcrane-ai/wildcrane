# Ingest & Transcription

## Input Handling

- **External links**: follow the bundled `reference-acquisition` skill (add `--write-description` when show notes help verify speaker names or chapters; never search the web for alternate feeds after an auth or permission block).
- **Text-only captions**: when only a text digest is needed and a platform page exposes visible timestamped captions, reading built-in captions via browser automation is allowed under `reference-acquisition`'s consent and handoff rules (or directly when saved in Studio config). Ask before saving that non-cookie preference via `$WILDCRANE_GUIDES_DIR/update-studio.md`.
- **Local media**: read project audio and video files in place without copying them into task assets; inspect streams and duration with `ffprobe`, extract keyframes directly into `frames/`, and reference project media via `project:<rel-path>` when attaching playback to the card.
- **Existing timestamped transcript**: verify it matches the source episode edition and normalize to UTF-8 WebVTT (`transcript.vtt`).
- **Un-timestamped transcript**: align it against the source audio. When the audio is unavailable, ask for it and flag the missing timecodes in any interim `digest.md`.

## Transcription Command

Run hosted transcription on the Runner:

```sh
akb tool transcribe <media> --language <auto|code> \
  --vtt <asset-dir>/transcript.vtt \
  --out <asset-dir>/transcript.json
```

- **Stream & cost notes**: `akb tool transcribe` reads any local media path in place, transcribes the first audio stream via an ephemeral upload (100 MiB WAV limit, separate from task assets), and bills `$0.00517/min` by the second.
- **Audio preparation**: if the input has multiple audio tracks or needs a smaller speech track, extract the target track with `ffmpeg` while preserving the `00:00:00` timeline origin so cue timestamps match the original episode.
- **Long audio**: if the extracted 16 kHz mono WAV exceeds the 100 MiB transcription upload limit or times out, split at quiet points in scratch space and add each chunk's start offset to its cues before merging. Check speech and timing at each join.
- **Original language**: keep `transcript.vtt` in the episode's original spoken language; never overwrite original quotes with translations in the transcript file.

## Verification

- **Timeline spot-check**: check timestamps near the opening, midpoint, and closing against the source media or chapter markers.
- **Speaker attribution**: add WebVTT `<v Speaker>` voice tags when speakers are reliably identifiable from introductions, show notes, or video frames; leave ambiguous turns unattributed rather than guessing.
- **Terminology**: verify proper nouns, technical terms, and numbers against show notes or authoritative references, fixing obvious ASR errors in `digest.md` while preserving spoken meaning.
