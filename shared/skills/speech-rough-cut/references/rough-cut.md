# Speech rough-cut contracts

Run these commands with Node.js, FFmpeg and FFprobe on `PATH`. MP4 output uses FFmpeg's `libx264` and AAC encoders.

```text
node scripts/detect-silence.mjs --source <media> --transcript <akb.json> --out <rough-cut.json>
  [--preset natural|tight] [--keep-before-ms <ms>] [--keep-after-ms <ms>]
node scripts/validate-rough-cut.mjs --plan <rough-cut.json> --transcript <akb.json>
node scripts/apply-cut.mjs --plan <rough-cut.json> --transcript <akb.json> --out-dir <new-dir>
  [--no-normalize]
node scripts/enhance-voice.mjs --input <edited.wav|edited.mp4> --out <out.wav|out.mp4>
  [--time-map <time-map.json>] [--m4a <preview.m4a>] [--no-denoise]
```

Pass the same local media to all three steps. Run from the transcription working directory when `source.media` in the input transcript is relative. Use the JSON from `akb tool transcribe`, with `language`, `source.media` and `segments[]`. Each segment has `id`, `text`, `start_ms` and `end_ms`. Optional `words[]` contains `text`, `start_ms` and `end_ms` in order, with positive durations and no overlap. An empty array and an omitted array both indicate segment-only timing.

## Silence suggestions

| Preset | Quiet threshold | Minimum candidate | Keep before | Keep after |
| --- | --- | --- | --- | --- |
| `natural` (default) | −40 dBFS | 700 ms | 160 ms | 180 ms |
| `tight` | −35 dBFS | 300 ms | 80 ms | 100 ms |

Each margin option overrides its preset value. The detector finds quiet candidates with `silencedetect`, leaves timed speech outside the cut, and checks short local peak and RMS windows at both edges. It marks unresolved candidates as keeps with `needs_listen: true`, including those that overlap a segment without word timings. Add semantic decisions to the resulting plan. Diagnostics go to stderr with a nonzero exit status.

## Cut plan

```ts
type RoughCut = {
  version: 1
  source: { media: string; duration_samples: number }
  decisions: {
    start_ms: number
    end_ms: number
    kind: 'filler' | 'retake' | 'silence' | 'stumble'
    action: 'keep' | 'remove'
    reason: string
    needs_listen?: true
  }[]
  segment_text?: Record<string, string>
}
```

The plan resolves `source.media` from the plan directory. The source clock starts at the earlier of the first audio and picture track starts and runs to the later of their ends. Cover art is ignored. Transcript times start at the audio track start, so add the audio offset when making decisions on the source clock. The sample clock runs at 48 kHz.

Use sorted, non-overlapping, half-open ranges of integer milliseconds within the source. Unlisted time is kept. Both validation and application reject invalid ranges, missing reasons, removal of the entire source, cuts through timed words, and removals marked `needs_listen`.

Listen before approving a semantic removal inside a segment without word timing. Supply the remaining text in `segment_text[segmentId]` for a partial semantic removal. Use an empty string when the cut leaves no spoken text in that segment. Once listening confirms a provisional cut, record the reason and clear `needs_listen` before setting `action: "remove"`.

## Edited files

Application writes the four files together to a new directory and preserves the inputs.

- **`edited.wav` or `edited.mp4`** contains the concatenated speech or synchronized speech and picture. Each cut edge has a fade of up to 5 ms. An 80 Hz high-pass, light compression and normalization toward −16 LUFS are enabled by default. `--no-normalize` skips those three stages and retains the short fades.
- **`time-map.json`** contains the bidirectional map below. Video is placed on the cumulative edited clock at frame boundaries. An MP4 with no surviving picture frames uses a black frame for its full duration.
- **`edited.transcript.json`** retains `language` and surviving segment IDs, with times on the edited clock. `source.media` is the edited media filename relative to this output directory. Deleted words and segments are omitted. The script uses the surviving words or the supplied `segment_text` to update edited text.
- **`edited.vtt`** contains the edited segment text and millisecond times as UTF-8 WebVTT.

```ts
type TimeMap = {
  version: 1
  sample_rate_hz: 48000
  source_duration_samples: number
  edited_duration_samples: number
  spans: {
    source: [startSample: number, endSample: number]
    edited: [startSample: number, endSample: number]
  }[]
}
```

The paired intervals are half-open and equal in length. Edited spans are contiguous from zero. Map a sample in either direction by carrying its offset into the paired interval. A deleted source sample has no edited counterpart.
