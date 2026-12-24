# Media: Motion Carousel

- **Frame-1 legibility**: every animated slide must read cleanly at frame 0 (or its settled poster frame) because feed thumbnails and fallback stills display a single static frame.
- **Subtle, purposeful motion**: keep slide clips short and loop-friendly (typically 3–6 seconds at 30 fps); animate hierarchy reveals, soft wipes, or gentle ambient drift rather than jarring flashes.
- **Deterministic rendering**: drive animations deterministically from CSS/GSAP/time parameters so `export-slides.mjs --mode export --video` or the Style Skill's motion script reproduces identical frames on every export.
- **Mixed static & motion decks**: keep motion only on slides where movement adds value (such as Cover or key transition slides) and export remaining slides as crisp PNGs unless full-deck motion is requested.
- **Dual output parity**: always deliver both **MP4** and a matching settled **PNG** for every animated slide so merchants can publish directly on motion-capable channels or fall back to stills without re-rendering.
- **Platform playback**: mark animated slides `loop: true` in delivered Storyboards and verify smooth looping without abrupt jump cuts before handoff.
