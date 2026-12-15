# Reference and pilot

## Sample and analyze

- **Short references (up to 60 seconds)** Use 15–20 seconds of core coverage from a continuous passage or a set of key shots. Use the whole reference if it is shorter than 15 seconds.
- **Long references (over 60 seconds)** Survey the full video and prioritize its most frequent shot families. Sample representative shots across sections, covering calm baseline, local accents, and high-density hooks or transitions where present. Use 20–30 seconds total by default. Expand to 35–50 seconds when the brief explicitly calls for broader coverage, such as an official benchmark template.
- **Style Skill extensions** Read the existing Skill and its examples first. Select one or two new move families from the supplied time ranges or clips and sample the beats needed to compare them.
- **Sample file** Keep each selected phrase, action and effect intact at source speed. Use FFmpeg to make a browser-playable `reference/excerpt.mp4` with the original aspect ratio and sound. Join key shots without added transitions and record source ranges in playback order.
- **Style** Study color, type, composition, depth and pacing shifts. Replay key moments with sound to see when visuals stay calm and when camera, graphics, speech, music, effects and pauses pull focus.

## Build and check

- **Voice** When the reference uses narration, record fresh lines with similar delivery and pacing even for a product demo, unless the brief says otherwise. Use supplied speech, local synthesis or [segmented TTS]($WILDCRANE_STUDIO_DIR/skills/segmented-tts/SKILL.md).
- **Timing** Time the new story to spoken emphasis, visible actions or both. Match how sound builds, accents movement and falls away. Let the action finish and the result stay readable.
- **Assets** Use code for typography, diagrams, charts and geometric motion, an original style board for generated layers, permitted footage for live action or collage, and [real UI](product-ui.md) for software. Use original or licensed materials.
- **Hosted tools** Confirm unapproved spend first. Choose a voice with `akb tool tts --list-voices` and synthesize with `akb tool tts --voice <name> --out <audio> "<text>"`. Use `akb tool image --ref <board> --aspect <ratio> --out <file> <prompt>` for clean layers without labels and `akb tool music --seconds <duration> --out <file> <prompt>` for a music bed. In a Runner task, use `akb tool transcribe <audio> --out <file>` only for captions or speech timing.
- **Playback** Keep assets relative to `video/index.html`. Run [HyperFrames]($WILDCRANE_STUDIO_DIR/skills/hyperframes/SKILL.md) lint, browser and keyframe checks. Alternate between the reference and pilot at normal speed with sound. For each selected family, check the cues that define it and record the source and pilot ranges and comparison result. Correct missing or mistimed cues before marking a move verified.

## Show the comparison

Pair the reference excerpt and `video/index.html` in one `<Compare frame="motion">`, labeling each side by role and topic (Reference original / Original pilot). Give the source time range and link the full source when available. For key shots, use playback times in `video/shots.yaml` markers and source timecodes in their notes.
