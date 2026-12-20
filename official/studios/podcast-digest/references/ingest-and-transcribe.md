# Ingest & Transcription

## Input Handling

- **Direct media URL**: fetch direct audio or video file URLs (`.mp3`, `.m4a`, `.wav`, `.mp4`, etc.) once with `curl` per the bundled `reference-acquisition` skill.
- **Platform link**: use a saved captions preference only for text-only work with a signed-in `ego-browser` session and visible timestamped captions. Otherwise download publicly once via `reference-acquisition` without cookies (add `--write-description` when show notes help verify speaker names or chapters).
- **Fail fast on auth or permission blocks**: if the first attempt fails with a login, anti-bot, or permission error, stop immediately—never retry a platform page with `curl`, probe browsers, search the web for alternate feeds, or apply cookies automatically. Ask the user in plain language to choose: (1) provide a local media/subtitle file or direct audio URL, (2) read the page's built-in timestamped captions via a signed-in `ego-browser` session when only a text digest is needed, or (3) if they still want to try rate-limited cookies, follow the risk-warning and confirmation flow in `reference-acquisition` before reading its cookie guide.
- **Save working preference**: after a non-cookie method (such as `ego-browser` captions for text-only digests) succeeds, ask before recording it in Studio config via `$WILDCRANE_GUIDES_DIR/update-studio.md`. Never save raw cookies, credentials, or automatic cookie-download flags in Studio config.
- **Local media**: inspect streams and duration with `ffprobe`; keep video files locally during the session for transcription, quote verification, and `ffmpeg` keyframe screenshot extraction into `frames/`.
- **Existing timestamped transcript**: verify it matches the source episode edition and normalize to UTF-8 WebVTT (`transcript.vtt`).
- **Un-timestamped transcript**: align it against the source audio. When the audio is unavailable, ask for it and flag the missing timecodes in any interim `digest.md`.

## Transcription Command

Run hosted transcription on the Runner:

```sh
akb tool transcribe <media> --language <auto|code> \
  --vtt <asset-dir>/transcript.vtt \
  --out <asset-dir>/transcript.json
```

- **Stream & cost notes**: `akb tool transcribe` transcribes the first audio stream, counts the extracted WAV against the task attachment limit, and bills `$0.00517/min` by the second.
- **Audio preparation**: if the input has multiple audio tracks or needs a smaller speech track, extract the target track with `ffmpeg` while preserving the `00:00:00` timeline origin so cue timestamps match the original episode.
- **Long audio**: if the full upload exceeds the attachment limit or times out, split at quiet points and add each chunk's start offset to its cues before merging. Check speech and timing at each join.
- **Original language**: keep `transcript.vtt` in the episode's original spoken language; never overwrite original quotes with translations in the transcript file.

## Verification

- **Timeline spot-check**: check timestamps near the opening, midpoint, and closing against the source media or chapter markers.
- **Speaker attribution**: add WebVTT `<v Speaker>` voice tags when speakers are reliably identifiable from introductions, show notes, or video frames; leave ambiguous turns unattributed rather than guessing.
- **Terminology**: verify proper nouns, technical terms, and numbers against show notes or authoritative references, fixing obvious ASR errors in `digest.md` while preserving spoken meaning.
