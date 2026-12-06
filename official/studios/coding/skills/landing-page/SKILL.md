---
name: landing-page
description: Create a new public-facing landing or promotional page using the project's brand and the Wild Crane template catalog.
---

# Landing page

1. **Gather brand context**: Collect the product name, logo, colors, fonts, selling points, and screenshots from the task and project.
2. **Confirm copy first**
   - If the current task has not selected `landing-page-copy`, add it with `akb task review <id> --add-previews landing-page-copy --preview-definitions-file <path>`. Pass a JSON array defining this ID with titles “Landing page copy” (en) and “落地页文案” (zh) and instructions to review the complete copy before design.
   - Draft the complete page copy from verified facts, including headlines, body copy, and CTAs. Save one Markdown file per requested language in the task's asset folder. Show one Asset in `<Preview id="landing-page-copy">` and, for multiple languages, use its `variants` to label and link every version, including the default `src` (`$WILDCRANE_DOCS_DIR/components/Asset.md`).
   - Save the Preview and ask the user to confirm the copy with `--mode confirm` as described in `$WILDCRANE_GUIDES_DIR/update-questions.md`. Revise the same Preview on feedback. Wait for confirmation of the displayed copy before choosing a template, designing, or rendering.
3. **Pick a template**: Search the catalog (`akb template list-tags --category ui`, `akb template search --category ui --tags website`) and fetch a match into an empty folder (`akb template get <name> --to <dir>`), or design from the brand if none fits.
4. **Read the selected template's source** and strip its original palette and demo assets.
   Adapt the layout, sections, typography, and media as needed to fit the project's brand, confirmed copy, and local assets.
   Drop unverified sections and re-confirm only if core product facts change.
5. **Review the design**: Follow the `ui-mockup` skill (`$WILDCRANE_STUDIO_DIR/skills/ui-mockup/SKILL.md`) for the `ui-design` Preview. List the template's `name`, `revision`, and preview URLs, and check the rendered page for off-brand backdrops and leftover template UI.
