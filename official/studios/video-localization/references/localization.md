# Localization reference

## Task configuration

Prefill `config` from the request. Confirm it before splitting captions.

| Field | Choices |
| --- | --- |
| Source and languages | Video path, original language, target languages |
| Delivery | Subtitled source, dubbed, or both. If undecided, settle the mode when reviewing subtitles on the source video. |
| Captions | Monolingual by default, or bilingual with an explicit line order. WebVTT sidecars by default, with styled burn-in on request. Record the maximum number of lines when specified. |
| Glossary and speakers | Protected terms, speaker IDs, and any authorized per-speaker references for dubbed outputs |

## Hosted audio

- **Transcribe**: `akb tool transcribe source.mp4 --language en --out transcript.json --vtt transcript.vtt`. Match the selected audio track to the source picture before translating. Use source dialogue and speaker changes to correct the ASR, then fit each translation to its cue and preserve glossary terms.
- **Separate**: For confirmed dubbing, prefer a clean music and effects stem. Otherwise run `akb tool stem-separate mix.mp3 --vocals vocals.mp3 --background background.mp3` inside the Runner task. Record the job ID and charge. Resume an existing job with `--job <id>` in place of the input. When a known clean stem is available, check alignment at the head, tail, and marked events within 50 ms, and listen for speech residue and lost effects. Align the background to video time zero before building the base MP4.
- **Clone**: After the corresponding subtitle is approved, run `akb tool tts --ref speaker.wav --language es --text-file line.txt --out clip.mp3`. Hosted cloning accepts `en`, `es`, and `zh`, with authorized 5–30 s references up to 5 MiB. Add `--ref-text` if known. For a clip that overruns its slot, shorten and reconfirm the line before resynthesizing. Check both the translated speech and voice resemblance.

## Review files

Keep one SRT or WebVTT and, when dubbed, one `audio-list.json` per language. Pass the same list to the subtitle generator and the mixer.

```json
[
  {
    "id": "line-01",
    "speaker": "A",
    "text": "Abre el panel de WildCrane.",
    "reference": "speaker-A",
    "src": "audio/line-01-v1.mp3",
    "start": 5,
    "end": 8,
    "volume": 0.85,
    "offset": 0
  }
]
```

Times are seconds on the video timeline. A segment starts at `start`, plays from `offset`, and stops at `end` or the end of the file. Use a stable cue ID and a local reference ID. Include the translation only in `text` when captions are bilingual. Keep references private.

- **Source review**: Generate the overlay with `to-overlay.mjs --input <captions> --out <overlay.html>` (via Node). For styled captions also pass `--css <style.css>`. Attach the overlay and matching caption file to the source MP4. Check strict line limits with Chromium at the video's display size.
- **Dub review**: Make the background-only MP4 once with `mix.mjs`. Add `--audio-manifest <audio-list.json>` to the same overlay generator. Reuse the base MP4 across languages and keep the clips under the task's Asset folder.
- **Revisions**: After caption edits, regenerate the overlay from the updated SRT/WebVTT and rerun affected wrap checks. When speech changes, update only its approved clip and manifest entry, then regenerate the affected language's overlay. Reuse unchanged clips and the same base MP4.

## Final files

In Land, use the confirmed caption source, selected audio, and per-language audio list. Save a WebVTT for each requested variant. Copy a WebVTT source as-is, or convert an SRT with `ffmpeg -i line.srt -c:s webvtt line.vtt`.

- **Subtitled source**: Keep the picture and selected original soundtrack. For burn-in, generate a fresh captions-only layer from the approved SRT/WebVTT and style in a scratch directory, and run `burn-in.mjs` on the source MP4. Use the saved review HTML only for preview playback.
- **Dubbed**: Run the mixer on the picture, using the aligned background and the approved audio list. For burn-in, use the picture with freshly rendered captions. For soft captions, keep the original picture stream.
- **Card**: Bind each final MP4 to its WebVTT in `video`. Use final file paths as the `variants` values and omit the live overlay so the final playback and the downloads use the same audio and picture.
