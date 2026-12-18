# Write a Studio

A Studio is a reusable way to do one kind of work. Write its instructions and review points in a `STUDIO.md` file.

## Create the definition

Put `STUDIO.md` at the root of its folder. YAML frontmatter sets the name, description and optional Previews. YAML key order sets Preview order. Use `## Work` and `## Land` for the workflow and delivery. Write Preview guidance in Markdown wherever it fits, including under an optional `## Previews` heading.

```markdown
---
name: Release notes
description: Draft release notes from changes shipping with a release.
previews:
  draft:
    title: {en: Release notes draft, zh: 发布说明草稿}
    description: {en: Review the draft before delivery., zh: 交付前审阅正文。}
---

## Work

Read the changes shipping with this release. Group user-visible changes by topic.

## Land

Save the approved draft to release-notes.md.

## Previews

### draft

Show the complete Markdown draft with links to the changes it describes.
```

## Add supporting files

Link instructions or examples using relative paths inside the Studio folder. Put reusable skills in `skills/<name>/SKILL.md`. Keep the instructions for this kind of work in the Studio and use [Preview components](/docs/previews) to decide how the output appears in review. When confirmed Preview feedback should carry across future tasks, add a short [Preview Memory](/docs/memory#preview-memory) policy under the relevant Preview heading (`$WILDCRANE_DOCS_DIR/memory.md`). If the Studio needs no Previews, omit the YAML map and the guidance.

## Add cover and OG images

Set optional `wildcrane.cover` and `wildcrane.ogImage` fields in the Studio's root `package.json`. Use a single path for all languages, or map language tags to paths.

```json
{
  "wildcrane": {
    "cover": "art/cover.webp",
    "ogImage": {
      "en": "art/og.en.png",
      "zh": "art/og.zh.png"
    }
  }
}
```

- **Cover (`wildcrane.cover`)**: shown inside Studio cards in the App and website gallery. Recommended `16:10` (for example `1280 × 800`); a single language-neutral visual works across locales.
- **OG image (`wildcrane.ogImage`)**: used for `og:image` and `twitter:image` on Studio detail pages. Recommended `1200 × 630` (`1.91:1`); when omitted, link previews fall back to `cover`, then the site default share image.
- **Files**: use regular PNG, JPEG (`.jpg` or `.jpeg`), or WebP files already in the Studio package. Use paths relative to the Studio root with forward slashes and no `.` or `..` components. Both fields may point to the same file.
- **Size**: up to 1 MiB per image and 4,096 pixels per side. The Studio's overall package limits also apply.
- **Languages**: use a nonempty map of unique BCP 47 tags. WildCrane tries the exact locale, its base language, English (including English variants), then the first listed image.

## Validate and create

Run these from a project connected to the workspace where you want to use the Studio. Replace `./release-notes` with the folder containing your definition.

```sh
akb studio validate ./release-notes
akb studio create ./release-notes --request-id create-release-notes
akb studio list
```

> [!TIP]
> Once it is available in the workspace, select it for a new task and choose which Previews to review. To start from an existing definition, run `akb studio clone <id> <folder>` and edit the new folder. The built-in **Studio Builder** can also help draft the definition and try it on a representative task.
