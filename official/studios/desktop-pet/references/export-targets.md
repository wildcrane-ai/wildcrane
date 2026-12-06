# Export Targets & Pet Contracts

Build all targets from the same 11 aligned action folders (`actions/<state>/*.png`). Use ordered file names such as `00.png`, `01.png`. Keep the action folders and master atlas for future revisions.

## Codex V2 Contract (Primary Standard)

- **Version**: `spriteVersionNumber: 2` (required in `pet.json`).
- **Dimensions**: `1536 × 2288` (`8 columns × 11 rows`), `192 × 208` per cell.
- **Format**: Transparent `.webp` under `20 MiB` (lossless preferred; quality `92` fallback if oversized).
- **Transparency**: Transparent background outside the silhouette, all four atlas corners at alpha `0`, and every unused trailing cell in rows `0–8` strictly `max alpha = 0`.
- **Neutral pose**: Row 0, column 6 holds the static neutral pose. The packager copies the first idle frame into that slot, separately from the six-frame idle loop.
- **Single atlas**: Codex loads one `spritesheet.webp` per pet. Use distinct IDs and ZIPs for outfits and themes. See the [V2 adapter specification](https://docs.openpets.dev/pets/#codex-sprite-versions).

### Row Layout and Preview Timing

| Row | State | Scene Label (zh) | Frames | Frame Durations (ms) |
| --- | --- | --- | ---: | --- |
| 0 | `idle` | 待机 | 6 | `280, 110, 110, 140, 140, 320` |
| 1 | `running-right` | 向右移动 | 8 | `120 × 7, 220` |
| 2 | `running-left` | 向左移动 | 8 | `120 × 7, 220` |
| 3 | `waving` | 招手打招呼 | 4 | `140 × 3, 280` |
| 4 | `jumping` | 跳跃欢呼 | 5 | `140 × 4, 280` |
| 5 | `failed` | 出错受挫 | 8 | `140 × 7, 240` |
| 6 | `waiting` | 等待确认 | 6 | `150 × 5, 260` |
| 7 | `running` | 工作中 | 6 | `120 × 5, 220` |
| 8 | `review` | 完成待审阅 | 6 | `150 × 5, 280` |
| 9 | `look-a` | 眼神跟随 0°–157.5° | 8 | `140 × 8` (`000°` = 12 o'clock up, clockwise in `22.5°` steps) |
| 10 | `look-b` | 眼神跟随 180°–337.5° | 8 | `140 × 8` (`180°` down to `337.5°`) |

### Codex Package Layout (`<id>-codex.zip`)

```text
<id>/
├── pet.json
└── spritesheet.webp
```

`pet.json` fields:
- `id`: kebab-case ASCII matching folder name
- `displayName`: short pet name
- `description`: one concise sentence
- `spriteVersionNumber`: `2`
- `spritesheetPath`: `"spritesheet.webp"`

## All Supported Export Targets

| Target | Deliverable | Notes / Installation |
| --- | --- | --- |
| **Codex Desktop (V2)** | `<id>-codex.zip` | Extract `<id>/` into `${CODEX_HOME:-$HOME/.codex}/pets/<id>/` (or run `pet_package.py install-local`). |
| **ChatGPT (Web & Desktop)** | `chatgpt/spritesheet.webp` (and `.png`) | Upload directly at **Settings → Personalization → Pet → Upload pet** (no `pet.json` needed). |
| **OpenPets / other desktop shells** | `<id>-codex.zip` | In OpenPets, import the installed Codex pet. In Clawd on Desk, AgentPets, or Petdex, use the shell's Codex import if it supports V2. Live coding events require the shell's own local integration. |
| **Shimeji-ee** | `shimeji/img/<id>/shime1.png` … `shime46.png` | Copy `img/<id>` into a [standard Shimeji-ee installation](https://github.com/google-code-export/shimeji-ee/blob/master/readme.txt#L43). The 128×128 transparent frames reuse the closest pose from the pet animations for each default slot. |
| **2D engines** | `texturepacker/pet.json` + `spritesheet.webp` | Import the TexturePacker Hash atlas using the engine's atlas loader or importer. It includes 10 named tracks. |
| **Stickers and sharing** | `animated/<state>.webp` and `.gif` | Standalone clips for all 10 scenes. |

## Package and Revise

- Run `build` with `--actions-dir`, `--id`, `--display-name`, `--description`, and `--out-dir`. Check the Codex ZIP with `validate <id>-codex.zip` and review all ten clips for motion, clipping, and clean edges.
- For a revision, replace the affected aligned frames and run `revise-action` with `--base-atlas`, `--action`, and `--frames-dir` plus the same pet metadata and output destination. Use `look-a` or `look-b` for the affected half of the gaze sequence. Codex controls playback timing, so change the pose progression for a slower or quicker movement.
- For pixel actions, pass the same `--pixel-scale` to `build` and `revise-action` to keep hard edges in the scene previews and Shimeji frames.
- Run `install-local <id>-codex.zip` when local installation is requested, then `validate` on the installed folder.
