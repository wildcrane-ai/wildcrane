# Style Skill

Follow the [Agent Skills specification](https://agentskills.io/specification). Package the whole reference style as one Skill under `style-skill/<style-name>/` (not separate motion skills) with a lowercase hyphenated name and relative links that resolve after extraction.

Separate recognizable style rules from choices driven by subject or product. Keep the reference footage in the comparison and bundle only original or reusable assets.

- **SKILL.md** Name the style and its intended use (narration-led, software demo, or mixed). State the core visual, motion and audio rules, and link to the references and coverage record.
- **references/visuals.md** Define palette roles and expansion rules, typography, surfaces, lighting, depth, and framing. Provide a repertoire of staging moves for new content.
- **references/assets.md** Document the routes the style uses and mark any that the pilot did not exercise. Include a reusable aesthetic prompt and original style board when illustration is part of the style. For product UI, describe source, fixture, and capture requirements that a new product can satisfy with its own components.
- **references/motion-audio.md** Organize moves by density (calm baseline, local accents, and high-density hooks or transitions) and state when to switch. Relate movement, easing and holds to the voice, effects, music or silence. Let the new story determine shot order.

## Record coverage

Use `references/coverage.md` to show what the comparisons support.

- **Verified move families** For each family, cite the reference and pilot time ranges that passed comparison, say when to use the move, and link to a reusable technique example in the package with any assets it needs.
- **Observed, unverified move families** List families seen in the source with source timecodes. Mark which were outside the pilot and which failed comparison. State the inspected ranges if only part of the source was available.

## Extend an existing Skill

Work on a copy of the supplied Skill under its existing name. Use the [pilot comparison](pilot.md) to validate the new families. Merge passing moves, asset recipes and technique examples into the existing references, keeping prior verified moves, relative links and the Skill’s identity. Update the coverage record with the new evidence. Mark older moves without comparison evidence as unverified.

## Hand off and verify

Supply the extracted Skill in task assets or a project folder the Runner can read. Include the Skill path with the new topic or product brief.

> Use the Style Skill at `<path>/SKILL.md`. Apply its visual, motion, and audio rules to the new story and follow this Studio's Preview and delivery checks.

- **Narration-led → Faceless Talking-Head** Apply the visual rules to `config`, asset rules to `media`, and motion and audio rules to `video`. From a clean Skill copy, pick a new topic with fresh staging, build a multi-beat HyperFrames video from the media manifest, and run HyperFrames checks.
- **Software demo → Software Promo** Apply the Skill to the product brief, its real UI sources, and its own interaction beats. From a clean Skill copy, use another product, a different user goal, and a newly ordered sequence of meaningful actions and results. Follow its native capture and playback checks. Where the downstream Studio has yet to expose a Skill entry, apply the handoff to its editable video project.
- **Mixed → Match the new brief** Use Faceless Talking-Head for a narration-led outcome or Software Promo for a product-led one. Exercise both the narration and the interaction rules in the demo; use a new product whenever the Skill claims its UI workflow transfers.

Play the verification video with sound against the reference and pilot. Match the pilot's visual layering, scene or scale shifts, and motion density; if it loses a defining cue, copies the pilot's staging, or simplifies to a flat diagram, revise the Skill and retry. For an extension, test every added family plus one existing move, then deliver the merged package under its original name (updating the supplied directory if requested).

## Show the Skill

Show `SKILL.md`, the coverage record, reusable references, an original style frame when it helps, and the playable portability verification video (labeled with role and topic). For a software demo, show enough of the new sequence to see the action and its result.
