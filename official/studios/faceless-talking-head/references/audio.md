---
title:
  en: Narration and timing
  zh: 口播音频与时码
---

# Narration and timing

Keep source recordings untouched. Keep a WAV master outside the live project and transcode a compressed preview track (`media/voice.m4a`, reused as `video/assets/voice.m4a`) without changing timing. Use supplied approved audio as-is. Establish shot and caption times from the locked audio before sourcing visuals.

## Recorded speech or screen recording

Follow the bundled [speech rough cut skill]($WILDCRANE_STUDIO_DIR/skills/speech-rough-cut/SKILL.md). Reuse a transcript or run `akb tool transcribe <media> --out <transcript.json>` after cost approval. Default to natural pauses unless the request calls for a tighter cut. In `config`, share one 10–20 s sample of the proposed cut and cleanup; apply the full edit after confirmation with `--no-normalize` and listen for clean joins.

Polish and sample-lock to `time-map.json` so `edited.transcript.json` and `edited.vtt` stay aligned. Pass `--no-denoise` when the source is already studio-clean. For a screen recording, use the edited MP4 as input and output to retain picture sync.

```sh
node "$WILDCRANE_STUDIO_DIR/scripts/enhance-voice.mjs" \
  --input rough-cut-out/edited.wav \
  --time-map rough-cut-out/time-map.json \
  --out audio/voice-master.wav \
  --m4a media/voice.m4a
```

## Script-to-TTS

For hosted voices, pass the catalog `id` to `--voice` for downloads and synthesis. Quote IDs containing spaces.

### Voice auditions

- **Public samples**: Match `language` and `styleTags` to the script, then download three `standard` samples for free without approval. Try another matching voice if a clip is missing. Report unavailable samples or catalog access without falling back to paid synthesis.

  For a Chinese explainer, try these three voices from the task asset folder.

  ```sh
  akb tool tts --list-voices
  akb tool tts --sample --voice presenter_female --out config/presenter_female.mp3
  akb tool tts --sample --voice male-qn-jingying --out config/male-qn-jingying.mp3
  akb tool tts --sample --voice "Chinese (Mandarin)_Wise_Women" --out config/wise-women.mp3
  ```

- **Live auditions**: Synthesize a short clip only when using an authorized voice clone or when the user explicitly asks to hear the current script opening. Use the same natural 5–8 s excerpt from the opening for hosted voice comparisons. For an authorized clone, use `--ref <audio> --language <code>` with a 5–30 s reference up to 5 MiB. Follow the [configuration guide](config.md#revised-script-and-cost) for any unapproved cost.

  ```sh
  akb tool tts --voice "Chinese (Mandarin)_Wise_Women" --tier standard --out config/live-audition.mp3 "先看一个例子。我们从日常的一次选择说起。"
  ```

Never use robotic local OS speech (`say`) as a recommended voice unless the user explicitly asks for zero-cost offline draft audio.

### Full narration (after `config` confirmation)

Follow the bundled [segmented TTS skill]($WILDCRANE_STUDIO_DIR/skills/segmented-tts/SKILL.md) with the approved voice and tier. Split short scripts by shot or idea and long scripts (including 40+ minutes) by chapter at natural breaks. Assemble `narration.wav` as master, transcode `media/voice.m4a` without shifting timing, and copy exact segment timings into `media/shots.yaml`. On script edits, regenerate only changed segments and reuse unchanged clips.
