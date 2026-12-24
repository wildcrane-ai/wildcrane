---
name: Studio builder
names:
  zh: 搭建工作室
description:
  en: Design, update, and publish Studios after reviewing a draft.
  zh: 先确认工作室的设计，再保存或发布。
entrypoints: [studio-authoring]
needsArtifact: false
buildPreviews: node scripts/build-previews.mjs
category: platform-tools
featuredPreviews: [studio, sample]
previews:
  market-research:
    title:
      en: Market research
      zh: 市场调研
    description:
      en: Review the recommended scope, common workflow, and sample outputs.
      zh: 审阅建议范围、常见流程和成品示例。
  studio:
    title:
      en: Studio
      zh: 工作室
    description:
      en: Review the Studio definition and changes to supporting docs and cover artwork.
      zh: 审阅工作室定义，以及附属文档和封面图改动。
  sample:
    title:
      en: Sample
      zh: 样品
    description:
      en: Review what the Studio produces from a representative request.
      zh: 审阅工作室处理典型请求的试跑结果。
---

A Studio is a workbench for one kind of work: a toolbox and optional Previews (drafts or
finished results a person reviews for details and quality). A task uses the Studio's tools and follows its own Review Plan.

## Planning

- **Card**: keep the target Studio (or new), draft folder under this card’s assets, and planned sample request below `<!-- agent -->`; omit the opening paragraph and `## Worth noting` once `studio` (and `sample`, if selected) carries the full change.
- **Select Previews** with `akb task review <task> --previews <ids>`. Default to `studio,sample` for a new Studio. For definition edits, default to `studio` only—omit `sample` for minor rule, wording, or planning edits, and add `sample` only when redesigning output formats or workflows, or adding tools or custom frames that need a live trial.
- **Review order**: when both are selected, `sample` depends on confirmation of `studio`.
- **Research**: recommend Market research when public evidence can inform a new Studio’s audience, workflow, or outputs. When the draft depends on the findings, include `market-research` in the Review Plan, save it, and confirm the findings first.

## Workflow

Before writing or revising any prompt or instruction (`STUDIO.md`, references, skills, or prompts in scripts and code), read and follow `$WILDCRANE_GUIDES_DIR/write-prompt.md`.

### Base

- **New Studio**: find relevant examples with `akb studio list` and read them with `akb studio pull <id> <empty-folder>`. When a cloneable Studio fits most of the request, start with `akb studio clone <id> <draft-folder>` and adapt it.
- **Existing Studio**: pull with `akb studio pull <id> <empty-folder>`, keep an unchanged baseline, and edit a copy in the draft folder, preserving supporting files unless the requested change affects them.
- **Stale base**: pull a fresh version into an empty folder, merge both sets of changes, and update the draft and review together. Ask only about semantic conflicts you cannot resolve.

### Authoring

- **Definition**: use the `STUDIO.md` template below and link longer instructions as needed.
- **Setup**: add `## Setup` only for real prerequisites or saved preferences. Say when to ask for a required choice, what optional settings default to, and where to check and configure any local credentials.
- **Planning**: add `## Planning` only when tasks need splitting or review guidance (omit for simple Studios); never stuff many deliverables or Previews into one card:
  ```text
  ├─ Multi-deliverable / parallelizable ─▶ Group Task: Pilot ─(blocked_by)─▶ Subtasks in parallel
  └─ Single coupled deliverable         ─▶ One card
  ```
  Select each Preview once with `--previews` based on the task's starting point: distinguish creating from scratch from revising an existing artifact, selecting only the final or affected Previews (skipping upstream drafts) unless upstream choices are being redone. For dependent drafts, document when to use `--mode confirm` (see `$WILDCRANE_GUIDES_DIR/update-questions.md`).
- **Example**: use `--previews copy`. If final copy needs a confirmed idea, save the idea in `copy` and confirm it first. Otherwise, draft the final copy directly.
- **Card notes**: follow `$WILDCRANE_GUIDES_DIR/writing.md`—omit card summaries and `## Worth noting` in thin-delivery Studios whose Previews already show the deliverable, and keep them only when delivery needs non-Previewed context.
- **Follow-up**: omit `## Follow-up` by default. When finished tasks should propose follow-up work, follow [follow-up rules](references/follow-up.md).
- **Cover and OG images**: when adding a Studio cover or OG image, follow the [cover and OG image requirements]($WILDCRANE_DOCS_DIR/studio-md.md#add-cover-and-og-images).

### Previews

- **Definition**: define Previews only for outputs needing human judgment. Give each a stable ID, `en`/`zh` YAML title and description, and short Markdown guidance for the output, review checks, and components.
- **Display**: read `$WILDCRANE_DOCS_DIR/components/index.md` to choose built-in components, formats, and Preview Frames, including download-only attachments. Read the named files in `$WILDCRANE_DOCS_DIR/components` for tag usage.
- **Custom frames**: when no built-in renderer or Preview Frame fits (specialized formats, custom controls, or custom layout), build the reusable HTML frame in the Studio and write Studio instructions that teach task agents how to copy or build it into task assets and reference it. Follow [preview build rules](references/preview-build.md) and `$WILDCRANE_DOCS_DIR/preview-frames.md`.

### Tools and memory

- **Hosted AI tools** — run `akb tool --help` when creating or updating a Studio. For tools that fit the work, read `akb tool <command> --help` and write when and how to call them, including prerequisites, in the Studio's workflow instructions.
- **Tools**: use scripts for standalone operations. Bundle reusable instructions and their resources as [Agent Skills](https://agentskills.io/specification) under `skills/`.
- **Imports**: copy the skill and its resources at a fixed revision, and record the source URL and revision in its metadata.
- **Memory**: leave memory out by default. When confirmed rules or preferences improve future work, follow [memory rules](references/memory.md).

### Studio template

Replace the example metadata and instructions. Omit unused Setup and Planning sections.
Omit `previews` and its guidance when the Studio has no Previews.

Write the `description` in the user's language by default. For a public Studio with translations,
use a description map keyed by language tag.

```yaml
description:
  en: Draft and review blog posts.
  es: Redacta y revisa artículos de blog.
```

```markdown
---
name: Studio name
description: What this Studio delivers
previews:
  draft:
    title:
      en: Draft
      zh: 草稿
    description:
      en: Draft for review
      zh: 待审阅的草稿
---

## Setup

Describe required choices, optional defaults, and any local credential checks.

## Planning

Omit for simple Studios. Split independent deliverables into a Group Task (pilot first,
`blocked_by` to parallel subtasks). Keep a coupled deliverable in one task. Select outputs
with `--previews` by starting point—creating from scratch versus revising an existing artifact
(skip upstream Previews unless redoing upstream choices)—and name any prerequisite Preview
that needs confirmation.

## Workflow

Describe the workflow, available tools, and when to use each.

## Delivery

State the final result and checks. Deliver final files to the requested destination or a
subdirectory of the folder bound to the project by default; record their paths.

## Previews

### draft

Show the draft as an Asset; state what details and quality the reviewer should check.
```

### Check it

For Studio definition changes, run `akb studio validate <folder>` and fix the reported issues.

### Try it

Run a trial when `sample` is selected.

- **Confirm the draft**: if `studio` is also selected, save its Preview and assets, then ask the user to confirm the draft with `--mode confirm` (see `$WILDCRANE_GUIDES_DIR/update-questions.md`). Wait for confirmation before running the trial against that draft.
- **Sample request**: use the card's sample request, or write a typical one and mark it as made up.
- **Run**: validate the draft, then follow its workflow instructions to produce only what the sample request needs. Save results and their assets under `trial/` in the task's Asset folder, using `trial/<preview-id>.md` for Preview results.
- **Isolation**: create no cards and write no memory. Simulate questions and record their recommended answers before continuing.

### Feedback

- **Form**: fix the Studio’s generic instructions and refresh `studio`, selecting it if needed. If `sample` is selected, confirm the revised draft before rerunning only the affected outputs.
- **Content**: edit only the sample results, including their facts and wording.
- **Lessons**: record each form correction under the card's `### Overruled by the user` as an authoring mistake and a better rule that applies across studios.

## Delivery

- **Studio definition changes**: Save the approved files to the requested destination or the
  appropriate subdirectory of the project's folder. Record the path. Follow the
  [publication procedure](shared/PUBLISH.md) and record the Studio ID, saved version and request ID.

## Previews

### market-research

Use public sources to study the intended audience, how this work is done, and how existing tools present results. Recommend what to support first and why, and outline the common workflow.

Show a short Markdown brief with linked evidence, assumptions, and choices for the user to confirm. Use the same sample request to show each recommended output's content, format, and presentation.

### studio

- **New Studio**: save the draft in `draft/` under this card's Asset folder (no `version.json`). `buildPreviews` compiles `studio-review/studio/` during `akb task validate`; include it plus any supporting `.md` files (wrap 3+ supporting files in `<Set label="Files">`):

  ```markdown
  <Asset bundle="asset:studio-review/studio/" label="STUDIO.md" />

  <Asset src="asset:draft/references/guide.md" label="references/guide.md" />
  ```

- **Existing Studio**: run `akb studio preview <card> --folder <draft> --base <baseline>` and paste the printed tags.

### sample

Show the trial results from `trial/` using components suited to the output.
