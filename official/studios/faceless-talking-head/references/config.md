---
title:
  en: Narration and style review
  zh: 口播与基调审阅
---

# Narration and style review

Lock voice, style, script, and budget with lightweight samples before generating full narration or sourcing shot media.

## Visual sample and voice auditions

- **Style frame**: Render one local PNG (`config/style-sample.png`) with real script copy (no meta labels or placeholder text) showing aspect ratio, palette, typography, and caption placement. Derive the look from the topic or a supplied style skill, avoiding generic AI slide cards (warm beige grids, centered rounded boxes, numbered step tags, pill clutter).
- **Voice auditions (script-to-TTS)**: Use the [audio guide](audio.md#voice-auditions) to retrieve three free public samples through AKB. Use the official catalog `name` in each audio `<Asset>` label and corresponding voice checkbox. Group three clips in a `<Set>` and identify public samples as fixed readings in its localized label.
- **Rough-cut sample (recorded speech)**: Attach one representative 10–20 s edited and denoised clip so the reviewer can confirm cut pacing and voice cleanup before locking the full track.

## Prefilled options

Below the visual and audio samples, list prefilled Markdown checkbox groups (`- [x]` recommended, `- [ ]` available) covering only the choices relevant to the request:

- **Voice & tier**: The auditioned hosted voices (with `standard` vs `premium` tier), authorized voice clone (`--ref`), or supplied recording. Check one.
- **Aspect ratio & visual direction**: Propose 2–3 distinct visual directions tailored to the topic or a supplied style skill, choosing the aspect ratio and visual form that best fit the script rather than defaulting to preset templates. Check one.
- **Captions & music**: Static semantic captions or word-highlighted captions; voice-only or subtle background music. Check selected options.

## Revised script and cost

- **Script**: Keep a supplied script verbatim, fixing only typos, slips, and read-aloud punctuation; rewrite only if asked, and flag factual issues or unclear cuts separately. Save the script in narration order to `config/revised-script.md` and show it as `<Asset src="asset:config/revised-script.md" label="Script" />` with a localized label. Omit the original, comparisons, and inline script text from the Preview body.
- **Cost line**: Include one line estimating Cloud spend for full-script TTS at the selected tier plus any planned `akb tool image` or `akb tool music` calls. Report zero Cloud cost for local-only work and mark unavailable prices as unknown.

Confirm `config` before generating full narration, locking the shot timeline, or starting other paid production. Follow `$WILDCRANE_GUIDES_DIR/update-questions.md` for unapproved spend, including any paid audition allowed by the audio guide.
