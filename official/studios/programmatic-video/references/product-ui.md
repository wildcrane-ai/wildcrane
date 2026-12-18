---
title:
  en: Real product UI and offline demo fixtures
  zh: 真实产品 UI 与离线演示数据
---

# Real product UI and offline demo fixtures

Load only when demonstrating software or live UI interactions.

## Source and fixture

- **Real UI source**: Use a permitted checkout (log its revision in agent notes) or supplied recordings. Render the real route or components—including loading, scrolling, and error states—never AI-generated UI, fake shells, or overlaid, clashing hand-drawn mock controls.
- **Offline Demo Fixture**: Stub external auth, API, and sync at their boundaries with seeded data, fixed IDs/timestamps, local assets, and a clean reset before each take.
- **Unreachable proof**: If the source cannot show a proof, ask via a task question (or one plain line in `config` when used) for access, recordings, or an alternate proof before capture.

## Capture and verification

- **Continuous take**: Capture in headless Chromium (chrome hidden) in one take at 2× DPR and 60 fps, scripting cursor travel, clicks, scrolling, responses, and holds. Use a fixed 1/60 s clock and frame sequence if real-time capture drops frames; apply pans, zooms, and crops in HyperFrames.
- **Framing**: Show the real interface cleanly without extra frames or badges unless the Style Skill specifies a shell; for 9:16, use edge-bleeding crop and pan per [vertical adaptation](style.md#vertical-916-adaptation).
- **Capture check**: Save viewport, fixture, script, and capture settings with the project. Verify dimensions and 60 fps with `ffprobe`, inspect motion for stutter, and check legibility at target size.
