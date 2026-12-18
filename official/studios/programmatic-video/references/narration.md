---
title:
  en: Narration, audio mastering, and subtitles
  zh: 口播、音轨定长与字幕
---

# Narration, audio mastering, and subtitles

Load this module only when the video includes spoken narration or recorded speech. Skip it entirely for music-only or silent videos.

Keep source recordings untouched. Keep a WAV master outside `video/` and transcode a compressed preview track (`media/voice.m4a`, copied to `video/assets/voice.m4a`) without shifting timing. Use approved supplied audio as-is. Establish shot and caption timings from the locked audio before sourcing visuals.

## Auditions and rough-cut samples

### Script-to-TTS voice auditions

Pass the catalog `id` to `--voice` for downloads and synthesis (quote IDs containing spaces).

- **Free public samples**: Run `akb tool tts --list-voices`, match `language` and `styleTags` to the script, and download three `standard` samples for free without approval:

  ```sh
  akb tool tts --list-voices
  akb tool tts --sample --voice <id> --out config/<file>.mp3
  ```

  Try another matching voice if a sample is missing; report unavailable samples without falling back to paid synthesis. Use each catalog `name` in the audio `<Asset>` label and corresponding checkbox, group the three clips in a `<Set>`, and identify them as fixed public readings in the localized label.
- **Live auditions**: Synthesize a short clip only for an authorized voice clone (`--ref <audio> --language <code>`, 5–30 s reference ≤ 5 MiB) or when the user explicitly asks to hear the current script opening. Use the same 5–8 s opening excerpt for comparisons after cost approval:

  ```sh
  akb tool tts --voice "<id>" --tier standard --out config/live-audition.mp3 "<excerpt>"
  ```

Never recommend robotic local OS speech (`say`) unless the user explicitly asks for zero-cost offline draft audio.

### Recorded speech or screen recording

Follow the bundled [speech rough cut skill]($WILDCRANE_STUDIO_DIR/skills/speech-rough-cut/SKILL.md). Reuse a transcript or run `akb tool transcribe <media> --out <transcript.json>` ($0.00517/min, billed by the second) after cost approval. Default to natural pauses unless asked for a tighter cut. In `config`, share one 10–20 s edited and denoised sample so the reviewer can confirm pacing and cleanup before locking the full track.

## Locking the full audio track

Run only after `config` is confirmed.

- **Recorded speech**: Apply the full cut with `--no-normalize`, listen for clean joins, then polish and sample-lock to `time-map.json` so `edited.transcript.json` and `edited.vtt` stay aligned (pass `--no-denoise` when already studio-clean; use the edited `.mp4` for `--input` and `--out` on screen recordings to retain picture sync):

  ```sh
  node "$WILDCRANE_STUDIO_DIR/scripts/enhance-voice.mjs" \
    --input rough-cut-out/edited.wav \
    --time-map rough-cut-out/time-map.json \
    --out audio/voice-master.wav \
    --m4a media/voice.m4a
  ```

- **Script-to-TTS**: Follow the bundled [segmented TTS skill]($WILDCRANE_STUDIO_DIR/skills/segmented-tts/SKILL.md) with the approved voice and tier. Split short scripts by shot or thought and long scripts by chapter at natural breaks. Assemble `narration.wav` as master, transcode `media/voice.m4a` without shifting timing, and copy exact segment timings into `media/shots.yaml`. On script edits, regenerate only changed segments and reuse unchanged clips.

## Subtitles and captions

- **Complement captions, never echo narration**: Let captions carry the full spoken line while the main canvas presents focal keywords, numbers, visual structure, or proof instead of repeating the script verbatim.
- **Render captions on locked cues**: Follow [animated subtitles]($WILDCRANE_STUDIO_DIR/skills/video-subtitles/SKILL.md) for word-highlighted captions, or [static subtitles]($WILDCRANE_STUDIO_DIR/skills/video-subtitles-static/SKILL.md) and [overlay burn-in]($WILDCRANE_STUDIO_DIR/skills/video-overlay-burn-in/SKILL.md) for standalone footage. Keep captions clear of player controls and platform safe zones.
