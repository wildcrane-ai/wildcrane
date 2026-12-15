---
name: Slide deck
names:
  zh: 演示文稿
description:
  en: Create wireframes, samples, and finished slides, with PowerPoint export on request.
  zh: 制作线框稿、样张和完整演示文稿，按需导出 PowerPoint。
needsArtifact: true
category: writing
previews:
  deck-draft:
    title:
      en: Wireframes & samples
      zh: 线框稿与样张
    description:
      en: Review slide structure and sample visual pages.
      zh: 审阅页面结构与代表性样张的视觉风格。
  slides:
    title:
      en: Slides
      zh: 演示文稿
    description:
      en: Review the finished slides or exported PowerPoint.
      zh: 审阅完整演示文稿或导出的 PowerPoint。
---

## Planning

- **Evidence first**: settle the audience, goal, setting, slide count, aspect ratio, language
  and visual recipe from the task, project and earlier decks.
- **Select Previews** with `akb task review <task> --previews <ids>` and prepare independent
  outputs directly. For a new full deck, recommend wireframes and three representative samples.
- **Confirm prerequisites** when `slides` depends on confirmed wireframes or samples. Save
  `deck-draft` and its assets, then ask for confirmation with `--mode confirm`
  (see `$WILDCRANE_GUIDES_DIR/update-questions.md`). Wait for the answer, then use the current confirmed draft
  to produce the deck, including rendering and export. Save and reconfirm draft changes first.
- **Start execution** through the existing task entry point.

## Work

Create or revise the requested slide work, reusing the project's applicable template and
brand.

- **Resources** — Follow the [page and narrative rules](shared/RULES.md). Use the
  [deck schema](shared/references/slides.schema.json) and [example](shared/references/deck.example.yaml)
  for the source. The [validator](shared/scripts/validate-storyboard.mjs) generates the
  [Storyboard](shared/references/storyboard.example.yaml) for review.
- **Changes**: preserve existing slide IDs, content, notes and assets outside the requested
  change; update affected pages and previews without remaking unrelated media or exports.

## Land

Deliver the requested slide outputs from the task's asset folder. For finished slides, check the
Storyboard and retain its render project. For PowerPoint, check slide order, one image per slide,
aspect ratio and speaker notes, then record the output path and reproducible rebuild command.

## Previews

### deck-draft

Show the wireframes or final-look samples the task requests.

- **Wireframes**: black text on white in one font; images, screenshots and charts are boxes
  labelled with their content; each slide has a sticky note on its layout and how to make its assets.
- **Samples**: use representative layouts in the final visual recipe; reuse existing samples
  when they still apply.
- **Preview** — Keep wireframes and samples in separate folders. Generate the requested
  lists from their deck sources and show each with its notes Asset when present.

  `<Storyboard src="asset:wireframes/storyboard.yaml" label="Wireframes" />`

  `<Storyboard src="asset:samples/storyboard.yaml" label="Samples" />`

- **Acceptance** — Check paging and zoom on the card. Check the notes against the page
  order and fix any errors in the source before regenerating the preview.

### slides

Produce or revise the requested finished slides or PowerPoint using the established visual
recipe and applicable confirmed wireframes and samples.

- **Slides**: keep the finished deck source, its preview, pages, assets and render project in
  `deck/`, with pinned dependencies and no machine paths. Preserve the wireframes and samples
  in their saved locations. Check each finished slide against its layout note and visual recipe.

  `<Storyboard src="asset:deck/storyboard.yaml" />`

  Include `<Asset src="asset:deck/notes.md" label="Speaker notes" />` when present.

- **PowerPoint**: export only when the task requests it; render affected pages to
  `slides/<slide id>.png` beside `deck.yaml` at `size` and pack that source
  with the Studio's [PowerPoint packer](references/deck-builder/scripts/pack-pptx.mjs) into
  `<short-name>.pptx`, using a lowercase slug of the card title. Never use a PowerPoint-generation library.
- **Existing images**: a task with approved image previews packs those images as they are;
  refresh any affected cached `slides/<slide id>.png` before packing.
- **Export preview**: show the requested PowerPoint as an Asset beside the slide preview.

  `<Asset src="asset:<short-name>.pptx" label="<card title>" />`
