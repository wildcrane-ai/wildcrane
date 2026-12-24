# Style Skill

Follow the [Agent Skills specification](https://agentskills.io/specification). Package one offline-complete Skill under `style-skill/<style-name>/` (lowercase hyphenated name, offline relative links, original or redistributable files) with transferable style rules separated from subject choices. Keep reference media, source timecodes, logs, and workspace paths (`reference/`, `verification/`) out of every file in the Skill.

## Scope

- **Composable (default)**: Most references combine distinctive moves (hooks, bookends, transitions, or looks) with a standard body style. Own only those moves, state what pairs with it and how shots hand off, and never duplicate companion Skills.
- **Standalone (minority)**: Use only when one cohesive style genuinely carries a full video on its own.

## Package

- **SKILL.md**: State composable vs. standalone scope (and companion role if composable) and triggers in YAML frontmatter `description`; put core rules and bundled links in the body.
- **references/visuals.md**: Define palette roles and expansion, typography, surfaces, lighting, depth, framing (with vertical balance), and staging moves.
- **references/motion-audio.md**: Group moves by density (calm baseline, local accents, high-density hooks or transitions), state when to switch, and tie motion, easing, and holds to voice, SFX, music, or silence. Let the new story govern shot order.
- **references/assets.md**: Document asset routes (code, permitted footage, [real product UI](product-ui.md), and AI-generated layers) and mark unexercised routes.
- **examples/**: Store one or more approved editable `verification/` videos here at Land (each in `examples/<name>/` when multiple; `index.html`, `shots.yaml`, and relative assets)—not a separate synthetic sampler.
- **references/coverage.md**: State scope, map verified move families to real scene IDs in `examples/` (separating companion scenes in paired examples), and list capability boundaries (optional modes, unexercised routes, and out-of-scope limits).

## Extend or revise an existing Skill

Work on a copy under its existing name. For minor rule, wording, or metadata edits that do not change transfer results, skip blind-testing and keep existing `examples/` intact. When extending, merge new rules and asset recipes into `references/*.md`, blind-test every added move family plus at least one existing move in `verification/`, keep still-relevant prior examples alongside `verification/` in `examples/` at Land, and index all examples' real scene IDs in `SKILL.md` and `references/coverage.md`.

## Blind-test

- **Isolation**: Launch a fresh subagent with only the clean Skill (plus a fitting companion Skill from `akb template` or the user when composable), a story-only brief (new topic or product, language, aspect ratio, approximate length, and UI source if needed), output folder `verification/`, and tool paths—never share the reference or prescribe its shot order or timings.
- **Build**: Build one complete editable HyperFrames video at `verification/index.html` with `shots.yaml` and relative assets (using a distinct product or workflow for software demos). Match the style's audio (supplied speech, local synthesis, or [segmented TTS]($WILDCRANE_STUDIO_DIR/skills/segmented-tts/SKILL.md) when narrated) and pass [HyperFrames]($WILDCRANE_STUDIO_DIR/skills/hyperframes/SKILL.md) `lint`, browser `check`, and keyframe checks.
- **Hosted tools**: Confirm unapproved spend first. Use `akb tool tts --list-voices` and `akb tool tts --voice <id> --out <audio> "<text>"`, `akb tool image [--ref <image>] --aspect <ratio> --out <file> <prompt>` (clean layers without labels), `akb tool music --seconds <n> --out <file> <prompt>`, and `akb tool transcribe <media> --out <file>` (in Runner tasks, for captions or speech timing only).
- **Iterate**: Compare `verification/index.html` with `reference/excerpt.mp4` at normal speed with sound. Fix the Skill and re-test—never hand-patch `verification/`—if defining cues drop, mistime, flatten, lose vertical balance, or mimic the reference's layout.

## Show the review

- **Comparison (`video`)**: Pair the reference clip (`project:<rel-path>` when using an uncut short project file, or `asset:reference/excerpt.mp4`) and `asset:verification/index.html` in one `<Compare frame="motion" shots="asset:verification/shots.yaml">`. Put source time ranges and the source link in Preview text outside the video and Skill.
- **Skill brief (`skill-brief`)**: Write a 5-second scannable Markdown brief for human reviewers—never embed or attach raw `SKILL.md`, `references/*.md`, or `.diff` files (those are Agent implementation source; reviewers verify quality in `video` and inspect source in the delivered folder).
  - **New or extended Skill**: Put an original visual style board image (`<Asset>`) at the top if produced, followed by compact bullets for: delivery path and standalone vs. composable positioning (with companion pairing if composable); covered core moves (highlighting additions when extending) and explicit out-of-scope boundaries; external tool or asset dependencies; and a tight file list with a half-sentence purpose per file.
  - **Minor Skill edit (no blind-test)**: Present a plain-language change brief with 3–5 change takeaways, impact scope, and the touched file list (no diffs).
