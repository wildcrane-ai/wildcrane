# Reference analysis

- **Short references (up to 60 seconds)**: Sample 15–20 seconds of core coverage, or the whole clip if shorter than 15 seconds.
- **Long references (over 60 seconds)**: Survey the full video and sample 20–30 seconds across its most frequent shot families (calm baseline, local accents, high-density hooks or transitions), expanding to 35–50 seconds when the brief calls for broader coverage.
- **Extensions**: Read the existing Skill and its `examples/` first, then sample the beats needed for one or two new move families from the supplied clips.
- **Excerpt**: Read project reference videos in place without copying full originals into task assets. Reference an uncut short project clip directly as `project:<rel-path>` in `<Compare>`; otherwise keep each selected phrase, action, and effect at source speed and extract `reference/excerpt.mp4` with FFmpeg at the original aspect ratio and sound, joining shots without added transitions and recording source ranges in order outside the Skill package.
- **Dissect**: Replay key moments with sound to extract palette roles, typography, surfaces, framing, depth, asset routes, motion mechanics, sound structure, and pacing shifts.
- **No standalone pilot**: Never build a separate main pilot or pilot voiceover; at most run brief internal single-shot [HyperFrames]($WILDCRANE_STUDIO_DIR/skills/hyperframes/SKILL.md) code checks for complex mechanics and omit them from deliverables.
