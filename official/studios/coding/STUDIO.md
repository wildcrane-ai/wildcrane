---
name: Coding
names:
  zh: 软件开发
description: Plan and deliver changes to repository code, documentation, agent instructions, skills, and other project files. Handle general project work when no specialized Studio fits.
summaries:
  zh: 先确认改动方案，再写代码。
  en: Approve the plan, then the code gets written.
needsArtifact: false
allowedFollowUps: |
  Allow:
  - Refactors or optimizations with substantial, demonstrable benefits.
  - Fixes for evidenced bugs with plausible real-world triggers and impact worth fixing.
  - Significant gaps in existing functionality.

  Avoid:
  - Fixes for unreproducible or unverified bugs.
  - Issues already resolved by current code or covered by existing board tasks (queued, in progress, in review, etc.).
  - Overdesign, speculative abstractions, or low-value polish.
  - Release, deployment, publishing, or standalone verification/testing tasks — those are the user's call.
  - Redundant mechanisms, entry points, or artifacts for needs already met by existing functionality.
  - Defensive guards for contrived or unsupported edge cases, including low-impact bugs that require stacked rare conditions.
  - Work on deprecated, retired, or unmaintained components.
icon: software
previews:
  bug-context:
    icon: notebook
    title: {en: Bug context, zh: Bug 上下文}
    description: {en: "Use for fixes that need a review of the bug’s behavior, impact, or cause.", zh: "修复前需要审阅 Bug 的表现、影响或根因时使用。"}
  tech-choices:
    icon: stack
    title: {en: Tech choices, zh: 技术选型}
    description: {en: "Compare libraries, tools, or services when a technical choice needs review.", zh: "需要审阅库、工具或服务的选型时使用。"}
  emails:
    icon: email
    title: {en: Emails, zh: 邮件}
    description: {en: "Review new or changed email copy or layouts.", zh: "需要审阅新增或变更的邮件文案或排版时使用。"}
  ui-design:
    icon: screen
    title: {en: UI design, zh: 界面设计}
    description: {en: "Review new or changed screens, interactions, or user-facing content.", zh: "需要审阅新增或变更的界面、交互或用户可见内容时使用。"}
  api-docs:
    icon: api
    title: {en: API design, zh: 接口设计}
    description: {en: "Review new or changed public APIs, CLI commands, or data contracts.", zh: "需要审阅新增或变更的公开 API、CLI 命令或数据契约时使用。"}
  schema:
    icon: schema
    title: {en: Schema, zh: 数据库结构}
    description: {en: "Review database schema changes before implementation.", zh: "实施前需要审阅数据库结构变更时使用。"}
  compatibility:
    title: {en: Compatibility, zh: 兼容性}
    description: {en: "Review backward compatibility when a breaking change for external users or integrations requires a decision.", zh: "面向外部用户或集成的破坏性变更需要权衡兼容方案时使用。"}
  prompts:
    icon: prompt
    title: {en: Prompts, zh: 提示词}
    description: {en: "Review changes to agent prompts, skills, instructions, or prompt context.", zh: "需要审阅提示词、技能、指令或提示词上下文的变更时使用。"}
  competitor-research:
    icon: compare
    title: {en: Competitor research, zh: 竞品研究}
    description: {en: "Review competitor evidence when it informs a decision or answers a research question.", zh: "需要用竞品证据支持决策或回答调研问题时使用。"}
---

## Planning

Plan software changes with `akb guide refine` without editing project code. Use each Preview's
description to decide whether to select it. Read linked references or AKB Guides as needed.

## Work

Follow `akb guide implement` and the project's instructions. Use the
[implementation requirements](references/implement.md) to prepare the workspace, build and verify.

## Land

Follow the [landing requirements](references/land.md) to land the saved work and clean up the delivery workspace after archive confirmation.

## Previews

Read relevant files under `docs/kanban/memory/previews/coding/<preview-id>/{project,workspace}/` on demand.
These folders keep confirmed lasting preferences, rules and corrections; new notes belong to
`project/` unless the user explicitly confirms cross-project reuse in `workspace/`.
Files under `.conflicts/` are unresolved sources, not confirmed rules.

<Preview id="bug-context">

Include only what reviewers need to assess the bug and the proposed fix.

- **Opening sentence**: Explain when the bug occurs, what happens, and what should happen in one plain sentence. For visual or interaction bugs, show useful screenshots or a short recording with `<Asset>` (use `<Set>` for multiple captures or states) and point out where to look.
- **Occurrence likelihood**: Estimate high, medium, or low from the real-world trigger and available evidence, or mark it unknown.
- **Worth fixing**: Recommend fixing, deferring, or skipping based on user impact.
- **Deeper problem**: Trace the symptom to the underlying mechanism and distinguish observations from inferences.
- **Deeper fix**: Prioritize a fix that addresses the cause. If it exceeds the task's scope, explain the added work and what a symptom-level patch would leave unresolved. Ask the user to choose via `akb guide update-questions` before proceeding.

</Preview>

<Preview id="tech-choices">

Compare needed outside libraries, tools or services (always including keeping what is already
used and writing it ourselves); recommend on technical merits and ask an open question
(`akb guide update-questions`) for paid services, accounts, or vendor lock-in:

| Option | What it is | Pros | Cons |
| --- | --- | --- | --- |
| <name> | <half a line, with the version and licence you checked> | <what it gives this card> | <what it costs this card> |

**Pick: <name>** — <why it beats the others here, in one line>.

</Preview>

<Preview id="emails">

Write and render requested emails (subject, preview text and body) following
[email guide](references/emails.md).
Recommended display: desktop HTML, `device="mobile"` HTML and `.txt` Assets for one email;
Set for several.

</Preview>

<Preview id="ui-design">

Design requested copy, images, or screens using the project's design:
- **Copy or docs**: show full MD/MDX for new or reorganized files, diff for existing,
  `Field: value` per field for sourceless text, and navigation placement for new pages.
- **Images or animation**: prefer programmatic illustration (TSX, HTML, CSS, SVG); show
  animation as `.mp4` with `<Asset src="..." loop />`.
- **Screens**: use [landing-page](skills/landing-page/SKILL.md) for new promotional pages and
  [ui-mockup](skills/ui-mockup/SKILL.md) for screens based on existing product source.
Recommended display: Asset for one screen; Set for several screens or states.

</Preview>

<Preview id="api-docs">

Show only the shape of each new or changed user-facing or third-party interface,
using its signature or the structure of its request and response as appropriate.

</Preview>

<Preview id="schema">

Give one schema design (migration and backfill scripts belong to delivery): a DDL `diff`
of touched tables only, a `mermaid` `erDiagram` only when a foreign key is added or
repointed, and a one-line note only for risks that affect review (destructive, backfill,
rollback).
Recommended display: Asset for the diff; inline Markdown for the note.

</Preview>

<Preview id="compatibility">

Briefly state what breaks, who is affected, and the recommended migration with its compatibility tradeoff.

</Preview>

<Preview id="prompts">

Show changed instructions (unified `.diff` per target), following `akb guide write-prompt`;
include a one-line reason per file only when needed for review. When prompt context changes,
list what it is, its source, target prompt, rough size, and one-sentence reason.
Use inline Markdown for one small change and separate Assets for two changed files.
For more than two changed files, use a Set with one diff Asset per file.

</Preview>

<Preview id="competitor-research">

Compare relevant competitors beside our design (for named competitors without a planned
feature, write one capability table per competitor; for research-only cards, write a single
archive todo):

| | <Competitor> | Ours |
| --- | --- | --- |
| <aspect> | <how they do it, or "None"> | <how this card does it> |

**Verdict**: <what to borrow, and where we differ on purpose — one or two sentences>.

Sources use linked evidence pages.

Recommended display: inline Markdown table; Asset for a requested report.

</Preview>
