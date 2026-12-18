# Digest Blog Format

Write `digest.md` in the user's requested language (default to the user's language) as **one cohesive, illustrated blog post**—never a thin quick summary, a dry chronological recap, or a cluttered topic-index / entity-directory wall. Keep `transcript.vtt` in the episode's original spoken language.

## Blog Framework

1. **Title & Opening**:
   - Write an editorial title that names the real tension or thesis (not just "Episode Summary").
   - Add one compact metadata line right below the title: show/channel, speaker(s), publish date, duration, original episode link, and a relative link to `transcript.vtt`.
   - Open with 1–2 crisp paragraphs framing the core problem and why this episode is worth the reader's time.

2. **Structured Deep-Dive (3–4 thematic sections)**:
   - Organize around a clear logical framework (argument → mechanism/cases → evidence/limits), not a play-by-play transcript summary.
   - Blend clear narrative prose, concrete cases and numbers, and high-signal verbatim quotes with `[MM:SS]` timestamp links (e.g. `?t=<seconds>` when supported; include the brief original-language quote when translating across languages only where exact wording matters).
   - Stay strictly faithful to what was said: attribute self-reported metrics to the speaker and preserve stated caveats or limits.

3. **Interleaved Video Reference Screenshots (`frames/*.jpg`)**:
   - When the source is a video podcast, extract **3–6 high-signal frames** with `ffmpeg` into `frames/<slug>.jpg` beside `digest.md` and embed them as ordinary relative Markdown images (`![Brief descriptive caption](frames/<slug>.jpg)`) right next to the paragraphs they illustrate.
   - Pick frames that carry real visual information—slides, diagrams, frameworks, charts, code/UI demos, or key comparison screens—rather than repetitive talking-head shots.
   - Extract lightweight, sharp JPEGs (`ffmpeg -ss <sec> -i <video> -frames:v 1 -vf "scale='min(1280,iw)':-2" -q:v 3 frames/<slug>.jpg`) and visually inspect every extracted image to verify legibility and alignment with the text before referencing it.
   - Omit screenshots for audio-only podcasts.

4. **Editorial Viewpoints (延伸观点)**:
   - Label this section clearly as editorial analysis, separate from the speaker's statements.
   - Offer **2–3 substantive viewpoints**—counter-intuitive takeaways, where the speaker's method breaks down or requires hidden prerequisites, or how it contrasts with common industry practice.

5. **Open Questions (值得深挖的问题)**:
   - End the main body with **3–5 sharp, concrete questions** that the episode leaves open or that deserve deeper investigation.
   - Frame them so the reviewer can immediately pick one to challenge, ask for a deeper follow-up revision, or spin into downstream content.

6. **Minimal Source Note (optional, bottom)**:
   - Add 1–2 lines only when needed for ASR terminology corrections or data attribution caveats; omit standalone topic index tables and exhaustive tool/person directories.

## Review Checks

- Reads smoothly in 3–5 minutes as a real editorial blog post with clear visual rhythm—never a dense wall of dry tables or filler recaps.
- Every quote, figure, attribution, and video screenshot traces to a checked timestamp in `transcript.vtt` and the source video.
- Speaker claims and editorial viewpoints never blur in the same paragraph.
- All embedded image paths are local relative paths under `frames/` and verified visually.
