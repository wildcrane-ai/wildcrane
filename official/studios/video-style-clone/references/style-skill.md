# Style Skill

Follow the [Agent Skills specification](https://agentskills.io/specification). Package one self-contained Skill under `style-skill/<style-name>/` (lowercase hyphenated name, offline relative links, original or redistributable files) with transferable style rules separated from subject choices. Keep reference media, source timecodes, logs, and workspace paths (`reference/`, `verification/`) out of every file in the Skill.

## Package

- **SKILL.md**: Put style scope and triggers in YAML frontmatter `description` only; state core visual, motion, and audio rules and link bundled files in the body.
- **references/visuals.md**: Define palette roles and expansion, typography, surfaces, lighting, depth, framing (with vertical balance), and staging moves.
- **references/motion-audio.md**: Group moves by density (calm baseline, local accents, high-density hooks or transitions), state when to switch, and tie motion, easing, and holds to voice, SFX, music, or silence. Let the new story govern shot order.
- **references/assets.md**: Document asset routes (code, permitted footage, [real product UI](product-ui.md), and AI-generated layers) and mark unexercised routes.
- **examples/**: Store one or more approved editable `verification/` videos here at Land (each in `examples/<name>/` when multiple; `index.html`, `shots.yaml`, and relative assets)—not a separate synthetic sampler.
- **references/coverage.md**: Map verified move families to real scene IDs in `examples/` with when to use each, and list capability boundaries (optional modes, unexercised routes, and out-of-scope limits).

## Extend or revise an existing Skill

Work on a copy under its existing name. For minor rule, wording, or metadata edits that do not change transfer results, skip blind-testing and keep existing `examples/` intact. When extending, merge new rules and asset recipes into `references/*.md`, blind-test every added move family plus at least one existing move in `verification/`, keep still-relevant prior examples alongside `verification/` in `examples/` at Land, and index all examples' real scene IDs in `SKILL.md` and `references/coverage.md`.

## Blind-test

- **Isolation**: Launch a fresh subagent with only the clean Skill, a story-only brief (new topic or product, language, aspect ratio, approximate length, and UI source if needed), output folder `verification/`, and tool paths—never share the reference or prescribe its shot order or timings.
- **Build**: Build one complete editable HyperFrames video at `verification/index.html` with `shots.yaml` and relative assets (using a distinct product or workflow for software demos). Match the style's audio (supplied speech, local synthesis, or [segmented TTS]($WILDCRANE_STUDIO_DIR/skills/segmented-tts/SKILL.md) when narrated) and pass [HyperFrames]($WILDCRANE_STUDIO_DIR/skills/hyperframes/SKILL.md) `lint`, browser `check`, and keyframe checks.
- **Hosted tools**: Confirm unapproved spend first. Use `akb tool tts --list-voices` and `akb tool tts --voice <id> --out <audio> "<text>"`, `akb tool image [--ref <image>] --aspect <ratio> --out <file> <prompt>` (clean layers without labels), `akb tool music --seconds <n> --out <file> <prompt>`, and `akb tool transcribe <media> --out <file>` (in Runner tasks, for captions or speech timing only).
- **Iterate**: Compare `verification/index.html` with `reference/excerpt.mp4` at normal speed with sound. Fix the Skill and re-test—never hand-patch `verification/`—if defining cues drop, mistime, flatten, lose vertical balance, or mimic the reference's layout.

## Show the review

- **Comparison (`video`)**: Pair `reference/excerpt.mp4` and `verification/index.html` in one `<Compare frame="motion" shots="asset:verification/shots.yaml">`. Put source time ranges and the source link in Preview text outside the video and Skill.
- **Skill package (`style-skill`)**: Group `SKILL.md` and `references/*.md` in a `<Set>`. When extending or revising a Skill, pair each changed file with its `.diff` (outside the Skill) under the same `label`.
