---
name: Desktop pet
names:
  zh: 桌宠制作
description:
  en: Turn text, photos, or character art into animated desktop pets for Codex, ChatGPT, OpenPets, Shimeji-ee, and 2D engines.
  zh: 用文字、照片或角色图制作桌宠，预览全套动作并导出到 Codex、ChatGPT、OpenPets、Shimeji-ee 和 2D 引擎。
needsArtifact: true
buildPreviews: uv run --script scripts/build_previews.py
previews:
  character:
    title:
      en: Character design
      zh: 角色造型
    description:
      en: Confirm the character design before animation.
      zh: 确认角色造型后再生成动画。
  pet:
    title:
      en: Desktop pet
      zh: 桌宠成品
    description:
      en: Review every animated scene and download the validated packages.
      zh: 同屏审阅全部场景动图，下载已校验的安装包。
category: games-interactive
featuredPreviews:
  - character
  - pet
---

## Setup

Run the bundled scripts with `uv run --script` or Python 3.10+ with Pillow and NumPy. Local video import uses FFmpeg on the Runner. Use `akb tool image` or an available image generator when the request calls for generated art.

## Planning

- **New pet or variant**: Select `character,pet`. Save the base design in `character` and use `--mode confirm` (see `$WILDCRANE_GUIDES_DIR/update-questions.md`). Wait for approval of the chosen design before animating it. Reconfirm changes to the base design before resuming.
- **Action revision**: Select `pet` for edits that keep the approved design. Revise only the requested action and refresh its finished preview and packages in place.
- **Multiple pets or outfits**: Keep each pet or outfit in its own package. Use dependent Group Task subtasks for independently deliverable pets after a shared design is confirmed.

## Workflow

- **Design**: Accept text, photos, and character references. Use the [style presets](references/style-presets.md) to choose a route and offer 2–3 designs when style is unspecified.
- **Animate**: Select by source asset and the requested motion. Use supplied motion references when they help.
  - [2D code animation](skills/sprite-animation-code/SKILL.md) for flat pixel art with layered parts or local motion references.
  - [2D generated strips](skills/sprite-animation/SKILL.md) for illustrated poses grounded in approved art.
  - [Sprite stacking](skills/sprite-stacking/SKILL.md) for angular 2.5D volumes carved at native cell size from four views and animated as separate stacks.
  - [3D sprite animation](skills/sprite-animation-3d/SKILL.md) for volume and perspective driven by a 3D proxy or model.
- **Package**: All routes deliver aligned transparent frames. Follow [export targets](references/export-targets.md) for nine states, sixteen gaze directions, and platform formats. Build and validate the packs with `scripts/pet_package.py` before review.

## Delivery

Deliver validated packages to the requested destination or a subfolder of the project. When asked to install locally, run `install-local` and validate the installed Codex folder. Record delivered paths and any requested platform setup in the task.

## Previews

### character

Show the transparent base design, or one labeled top, side, front, and back sheet for sprite stacking. Confirm the silhouette, palette, and signature details across the views. Group style candidates in a `<Set>`.

### pet

Use one `<Set>` per pet to show all 10 animated WebP clips for checking motion and transparency. Attach the validated Codex V2 and multi-platform ZIPs as downloadable `<Asset>`s. Limit the preview to the motion grid and downloads.
