---
name: Desktop pet
names:
  zh: 桌宠制作
description:
  en: Turn text, photos, or character art into animated desktop pets for Codex, ChatGPT, OpenPets, Shimeji-ee, and 2D engines.
  zh: 用文字、照片或角色图制作桌宠，预览全套动作并导出到 Codex、ChatGPT、OpenPets、Shimeji-ee 和 2D 引擎。
needsArtifact: true
buildPreviews: uv run --script scripts/build_previews.py
icon:
  - d: M5 10 L7 4 L10.5 7.5 L13.5 7.5 L17 4 L19 10 C20 14.5 17.5 19.5 12 19.5 C6.5 19.5 4 14.5 5 10 Z
    f: p
    o: true
  - d: M8 17.5 H16
    s: m
    w: 2.5
  - d: M9.2 12.2 V13.6 M14.8 12.2 V13.6
    s: k
    w: 2
category: games-interactive
featuredPreviews:
  - character
  - pet
previews:
  character:
    icon: image
    title:
      en: Character design
      zh: 角色造型
    description:
      en: Confirm the transparent character design before animation.
      zh: 确认透明底造型后再生成动画。
  pet:
    icon: image
    title:
      en: Desktop pet
      zh: 桌宠成品
    description:
      en: Review every animated scene and download the validated packages.
      zh: 同屏审阅全部场景动图，下载已校验的安装包。
---

## Setup

Run the bundled scripts with `uv run --script` or Python 3.10+ with Pillow and NumPy. Local video import uses FFmpeg on the Runner. Use `akb tool image` or an available image generator when the request calls for generated art.

## Planning

- **New pet or variant**: Select `character,pet`. Save the transparent designs in `character` and use `--mode confirm` (see `$WILDCRANE_GUIDES_DIR/update-questions.md`). Wait for approval of the chosen design before animating it. Reconfirm changes to the base design before resuming.
- **Action revision**: Select `pet` for edits that keep the approved design. Revise only the requested action and refresh its finished preview and packages in place.
- **Multiple pets or outfits**: Keep each pet or outfit in its own package. Use dependent Group Task subtasks for independently deliverable pets after a shared design is confirmed.

## Work

- **Design**: Accept text, photos, and one or more character references. Use the eight [style presets](references/style-presets.md) and offer 2–3 candidates when style is unspecified.
- **Animate**: Make pixel actions locally by default with [code-only sprite animation](skills/sprite-animation-code/SKILL.md). Use supplied motion references when they help. Follow [sprite animation](skills/sprite-animation/SKILL.md) for non-pixel strips—generate real pose sheets instead of shearing, cut-pasting, or drawing mismatched geometric props over a static image.
- **Package**: Follow [export targets](references/export-targets.md) for nine states, sixteen gaze directions, and platform formats. Build and validate the packs with `scripts/pet_package.py` before review.

## Land

Deliver validated packages to the requested destination or a subfolder of the project. When asked to install locally, run `install-local` and validate the installed Codex folder. Record delivered paths and any requested platform setup in the task.

## Previews

### character

Show the transparent base design as an `<Asset>`, or group style candidates in a `<Set>`. Confirm the shape, palette, and signature props.

### pet

Use one `<Set>` per pet to show all 10 animated WebP clips for checking motion and transparency. Attach the validated Codex V2 and multi-platform ZIPs as downloadable `<Asset>`s. Limit the preview to the motion grid and downloads.
