---
name: Studio builder
names:
  zh: 搭建工作台
description: Designs, updates, and publishes studios—including their Dashboards and UI—through reviewed drafts.
summaries:
  zh: 先确认工作台的设计，再保存为你的工作台。
  en: Approve the studio's design, then it's saved as yours.
entrypoints: [studio-authoring]
needsArtifact: false
icon: studio-kit
previews:
  market-research:
    icon: compare
    title:
      en: Market research
      zh: 市场调研
    description:
      en: Review the recommended scope, common workflow, and sample outputs.
      zh: 审阅建议范围、常见流程和成品示例。
  studio:
    icon: studio
    title:
      en: Studio
      zh: 工作台
    description:
      en: Review the STUDIO.md definition and real changes.
      zh: 审阅工作台定义与实际改动差异。
  dashboard:
    icon: screen
    title:
      en: Dashboard
      zh: 仪表盘设计
    description:
      en: Review internal Studio Dashboard layouts, interactions, and UI mockups.
      zh: 审阅挂载在当前域名下的内部 Studio Dashboard 布局、交互及原型设计。
  files:
    icon: file
    title:
      en: Files
      zh: 附属文件
    description:
      en: Review supporting scripts, guides, and references.
      zh: 审阅配套脚本、指南与参考文件。
---

A Studio is a workbench for one kind of work: a toolbox and optional Previews (drafts or
finished results a person reviews for details and quality). A task uses the Studio's tools and follows its own Review Plan.

## Planning

- **Card**: name the target studio or say it is new, the requested outcome, and a draft folder under this card’s assets. Give a new studio a sample request for its trial.
- **Research**: recommend Market research when public evidence can inform a new Studio’s audience, workflow, or outputs. If the Studio draft depends on confirmed findings, use `--previews studio,market-research` and confirm the findings first.

## Work

- For a new Studio, find relevant examples with `akb studio list` and read them with
  `akb studio pull <id> <empty-folder>` to learn how to write a good Studio. When a cloneable
  Studio fits most of the request, use `akb studio clone <id> <draft-folder>` and adapt the draft.
- **Writing**: before writing or revising studio instructions, read and follow `akb guide write-prompt`.
- **Definition**: use the `STUDIO.md` template below and link longer instructions as needed. Define Previews only for outputs needing human judgment—each with a stable ID, `en`/`zh` YAML title and description, and a short block naming the output, review checks, and components.
- **Preview display**: use `akb components` to choose components and formats, including download-only attachments. Use `akb components Set Storyboard` for usage. If `akb components` is unavailable, run `akb raw components --studio studio-builder --docs`.
- **Setup**: add `## Setup` only for real prerequisites or saved preferences. Say when to ask for a required choice, what optional settings default to, and where to check and configure any local credentials.
- **Planning**: add `## Planning` only when tasks need splitting or review guidance (omit for simple Studios); never stuff many deliverables or Previews into one card:
  ```text
  ├─ Multi-deliverable / parallelizable ─▶ Group Task: Pilot ─(blocked_by)─▶ Subtasks in parallel
  └─ Single coupled deliverable         ─▶ One card
  ```
  Select each Preview once with `--previews`. For dependent drafts, document when to use `--mode confirm` (see `akb guide update-questions`).
- **Example**: use `--previews copy`. If final copy needs a confirmed idea, save the idea in `copy` and confirm it first. Otherwise, draft the final copy directly.
- **Existing Studio definition**: start with `akb studio pull <id> <empty-folder>`, keep an unchanged baseline, and edit a copy in the draft folder, preserving supporting files unless the requested change affects them.
- **Stale base**: pull a fresh version into an empty folder, merge both sets of changes, and update the draft and review together; ask only about semantic conflicts you cannot resolve.
- **Icons**: follow references/icons.md for the Studio and optional Preview icons.
- **Tools** Use scripts for standalone operations. Bundle reusable instructions and their resources as [Agent Skills](https://agentskills.io/specification) under `skills/`.
- **Imports** Copy the skill and its resources at a fixed revision, and record the source URL and revision in its metadata.
- **Memory**: leave memory out by default; when confirmed rules or preferences improve future work, follow [memory rules](references/memory.md).

### Studio template

Replace the example metadata and instructions. Omit unused Setup and Planning sections.
If there are no Previews, omit the Preview blocks and metadata and keep `## Previews` empty.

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
with `--previews` and name any prerequisite Preview that needs confirmation.

## Work

Describe the workflow, available tools, and when to use each.

## Land

State the final result and checks. Deliver final files to the requested destination or a
subdirectory of the folder bound to the project by default; record their paths.

## Previews

<Preview id="draft">
Show the draft as an Asset; state what details and quality the reviewer should check.
</Preview>
```

### Check it

For Studio definition changes, run `akb studio validate <folder> --json` and fix the reported issues.

### Try it

Try only new studios.

- **Sample**: use the card's sample request, or write a typical one and mark it as made up.
- **Run**: after validation, follow the draft's work instructions and prepare only outputs needed by the sample request; save each result under `trial/<preview-id>.md` in the task's Asset folder, with its assets beside it.
- **Isolation**: create no cards and write no memory. Simulate questions and record their recommended answers before continuing.
- **Rerun**: after changes, rerun only affected outputs.

### Feedback

Separate feedback on preview form from sample content.

- **Form**: fix the Studio’s generic instructions, then rerun a new studio's trial or update an existing studio's review.
- **Content**: change sample facts and wording only in the sample or trial result.
- **Lessons**: record each form correction under the card's `### Overruled by the user` as an authoring mistake and a better rule that applies across studios.

## Land

- **Studio definition changes**: Save the approved files to the requested destination or the
  appropriate subdirectory of the project's folder. Record the path. Follow the
  [publication procedure](shared/PUBLISH.md) and record the Studio ID, saved version and request ID.
- **Dashboard changes**: Build and publish the approved Dashboard using the
  [Dashboard delivery guide](references/dashboard.md). Record the returned URL.

## Previews

<Preview id="market-research">

Use public sources to study the intended audience, how this work is done, and how existing tools present results. Recommend what to support first and why, and outline the common workflow.

Show a short Markdown brief with linked evidence, assumptions, and choices for the user to confirm. Use the same sample request to show each recommended output's content, format, and presentation.

</Preview>

<Preview id="studio">

Run `akb studio preview <card> --folder <draft> --base <baseline>` (or `--base empty` for a new Studio). Show its `<Studio>` tag and any trial results using their recommended components.

</Preview>

<Preview id="dashboard">

Design or revise the internal Studio Dashboard (hosted under our domain) using
[ui-mockup](skills/ui-mockup/SKILL.md).
Recommended display: Asset for one screen; Set for several screens or states.

</Preview>

<Preview id="files">

Show the command’s attachment tags for all file changes in the Studio folder. Omit this Preview when none are listed.

</Preview>
