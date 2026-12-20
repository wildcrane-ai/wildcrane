# Studio definitions

## Definition

A Studio defines its workflow in `STUDIO.md`. The YAML frontmatter declares Preview
metadata and order. The Markdown body gives workflow, delivery and Preview guidance.

```markdown
---
name: Coding
description: Plan and deliver software changes.
category: software-web
featuredPreviews: [prompts]
previews:
  prompts:
    title: {en: Prompts, zh: 提示词}
    description: {en: Review changes to instructions., zh: 审阅指令变更。}
---

## Workflow

Produce only the requested work. Keep outputs concise.

## Delivery

Check the approved changes, merge them into the target branch, and record the commit and branch.

## Previews

### prompts

Show the changed instructions following `$WILDCRANE_GUIDES_DIR/write-prompt.md`.
Recommended display: inline Markdown for one small change, Assets for two files,
or Set for more than two files.

```

- **Metadata**: required non-blank `name` and `description`; optional `names`, `needsArtifact` and `previews`. Preview IDs are unique and lowercase with dashes.
  Custom Preview authoring requires non-blank `en` and `zh` entries in both `title` and
  `description`. Older definitions remain readable. Labels fall back to English, another supplied title, or the ID. Review points open
  the description when it is available in the current language.
- **Studio description**: `description: string | Record<string, string>`. Write a string
  in the user's language, or provide a nonempty translation map keyed by unique language tags
  accepted by `Intl.getCanonicalLocales`. All text must be non-blank. Display uses the selected
  locale or browser locale, its base language, then English. The default for a translation map
  without English is its first entry.
- **Catalog**: Optional `category` is one of `software-web`, `audio-video`, `writing`,
  `games-interactive`, or `platform-tools`. Omit it for an uncategorized Studio.
  Optional `maturity` is `stable` (the default) or `experimental`. Optional
  `featuredPreviews` lists one to three distinct, defined Preview IDs in display order.
  The catalog uses the first three Previews in definition order when omitted.
- **Follow-ups**: One optional, nonempty top-level `## Follow-up` section defines
  admission rules for Follow-up and Reflect. Omit it to disable both. Built-in Coding
  includes the section. The retired `allowedFollowUps` frontmatter field fails validation.
- **Schema**: use one shared strict JSON Schema, with additionalProperties:false for
  Studio metadata and each Preview metadata object, explicit locale keys, and no coercion.
  Reject nulls, malformed or duplicate YAML keys, unknown fields, and invalid locale values. `when`, `file`, `components`,
  `format`, `land`, `scheduled`, `memoryFiles`, `runtime`, `session`, `after` and `stages`
  do not belong in the new definition. YAML is checked before constructing its map.
- **Sections**: include one nonempty top-level `## Workflow` and `## Delivery`. Use `## Setup` and
  `## Planning` when needed. An optional `## Previews` can group Markdown guidance or links.
  Legacy `## Work` and `## Land` remain compatible for existing workspace Studios (official Studios require `## Workflow` and `## Delivery`); mixing canonical and legacy headings in the same file fails validation.
- **Preview order**: `previews` is optional. Its YAML key order sets catalog order. Use stable
  IDs when editing titles. Existing definitions with legacy body tags remain readable.
- **Context**: planning uses Markdown guidance from the pinned Studio definition. Delivery
  uses its current phase instructions and reads linked guidance as needed. Planning and
  delivery omit `## Follow-up` from their Studio instructions. Follow-up and Reflect use
  the source Studio's current published section on demand.
- **References**: keep safe local links to optional references, scripts and shared resources.
  Reject missing paths, traversal, absolute paths and escaping symlinks. Resolve
  `$WILDCRANE_STUDIO_DIR/<path>` against the package and `$WILDCRANE_GUIDES_DIR/<topic>.md`
  and `$WILDCRANE_DOCS_DIR/<path>` against the bundled files. Ordinary external evidence links stay links.
  Reading, validation or publication never executes a referenced script.
- **Task output**: wrap results in `<Preview id="<id>">` / `</Preview>`,
  with Markdown and existing components rendered inside them. The app supplies labels
  from the task-bound Studio map, not from generated text or the latest market
  version. `akb task validate` checks IDs, including recorded historical IDs, and declared
  component restrictions. Card sync and archive accept formatting defects. The review
  extracts valid closed blocks and displays remaining Preview tags as text. Single results
  display directly; multiple results retain Multitab and the full scrollable directory.
  Both devices display only the current result; Set remains the file selector inside it.
- **Studio definition validation**: CLI validation, create and update, Cloud writes, and official packaging
  use the same sections, YAML metadata and reference checks. Reject invalid input
  atomically.
  Source diagnostics identify the file, line, column, field or section path, code and repair
  hint; validators report errors without modifying files. The Agent fixes editable drafts
  from these diagnostics and reruns validation before continuing its authorized operation.

## Skills and resources

A Studio can keep text files at safe relative paths. The root version, publication and official catalog metadata files are reserved. Each optional Agent Skill has an
entry at `skills/<name>/SKILL.md` and can include scripts, references and templates under
the same directory. Use standard YAML metadata and Markdown instructions. For imports,
record the source URL and fixed revision under `metadata`. [Agent Skills specification](https://agentskills.io/specification)

A fresh runtime session receives a Markdown catalog with names, descriptions and
absolute SKILL.md paths. The Agent reads a skill and its resources when it needs them.
A new execution takes the latest publication. A continuing execution keeps its saved
version, and recovery fails explicitly if that snapshot is unavailable.

## Validation diagnostics

`akb studio validate <folder>` reports success for valid folders. On failure it
exits nonzero and prints each file, location, diagnostic and available repair hint.
HTTP writes report the same problems in `bad_request` error details and create no version.

| Code | Condition | Repair hint |
| --- | --- | --- |
| yaml-syntax / yaml-duplicate-key | Invalid YAML or repeated key | Correct the indicated YAML location |
| studio-schema | Unknown field, wrong type, legacy icon or invalid locale title | Correct the field against its expected schema |
| studio-delivery-missing | Studio body has no `## Delivery` section | Add the heading and describe delivery |
| studio-delivery-empty | The section has no instructions | Describe delivery, checks and what to record |
| studio-delivery-duplicate | Repeated `## Delivery` / `## Land` or mixed canonical and legacy headings | Combine instructions under one `## Delivery` heading |
| studio-delivery-legacy | Official Studio uses legacy `## Land` | Rename `## Land` to `## Delivery` |
| studio-workflow-missing / studio-workflow-empty / studio-workflow-duplicate | Missing, empty, repeated, or mixed `## Workflow` / `## Work` | Describe the workflow under one `## Workflow` heading |
| studio-workflow-legacy | Official Studio uses legacy `## Work` | Rename `## Work` to `## Workflow` |
| studio-follow-up-empty / studio-follow-up-duplicate | Empty or repeated `## Follow-up` | Use one section with admission rules, or omit it |
| studio-reference | Missing or unsafe linked resource or unknown Guide | Correct the indicated reference |

## CLI

The examples use a folder `./release-notes` containing the `STUDIO.md` above.
No command below starts an Agent or creates an approval.

### `akb studio validate <folder>`

Validates the complete folder, including skill files and resources. Invalid definitions
print diagnostics and exit nonzero.

```sh
akb studio validate ./release-notes
```

### `akb studio create <folder> --request-id <id> [--workspace <id>]`

Publishes the complete folder to the existing workspace scope, prints the saved Studio
and version, and writes `version.json`. The command requires a request ID and valid files.
Retries with the same request and payload return the original version. Reusing the ID
for different content fails rather than creating a second version.

```sh
akb studio create ./release-notes --request-id release-notes-1
```

### `akb studio pull <id> [folder]`

Writes the frozen current files plus `{id, version}` in `version.json` to an empty folder
and prints the Studio, version and destination. Nonempty destinations or inaccessible Studios fail.

```sh
akb studio pull wf-example ./release-notes-edit
```

### `akb studio clone <id> <folder> [--name <name>]`

Copies the latest definition and reusable files of a Studio from `akb studio list` to a
new or empty local folder. Omitting `--name` adds a copy suffix to the source names.
The draft includes README, ABOUT and package screenshots. It excludes the source's `version.json`. Studios with
MCP servers cannot be cloned. Skills and their resources are copied. The draft is validated before writing.

The command prints the source Studio, version and destination. Review as a new Studio
with `--base empty` and use `akb studio create` after approval.

```sh
akb studio clone blog-post ./technical-articles --name "Technical articles"
```

### `akb studio publish <folder> [--request-id <id>] [--dry-run]`

Replaces the complete definition against `version.json` and prints the version and result.
`akb studio push` is equivalent.
`--dry-run` prints what would be saved. On a moved baseline, pull into a fresh folder,
reconcile the files and review the result before publishing again.

```sh
akb studio publish ./release-notes-edit --request-id release-notes-2
```

`create`, `publish`, `validate`, and `preview` pack local Studio folders. A root `package.json` can
set `scripts.prepack` to a shell command. The command runs from the Studio source folder with
`STUDIO_PACK_DIR` set to a temporary copy. Write generated files to that copy. The packaged files
exclude the `prepack` entry and omit empty `scripts` and `package.json` left by its removal.

Agent sessions read bundled workflow guides from `$WILDCRANE_GUIDES_DIR/<topic>.md`,
product docs from `$WILDCRANE_DOCS_DIR/index.md`, and Preview Component usage from
`$WILDCRANE_DOCS_DIR/components/index.md`. For a pinned Studio, read `STUDIO.md`
and its linked files under `$WILDCRANE_STUDIO_DIR`. These are read-only paths.
Use the absolute paths supplied in the session context and run `akb update` to repair missing cache files.

### `akb studio list`

Prints one line per Studio with its ID, name, description, Preview IDs, and cached folder when available. Empty descriptions and Preview lists are omitted. Use `akb studio previews --studio <id>` for Preview IDs, titles and descriptions in YAML order. Read `STUDIO.md` from the cached folder for authoring guidance.

### `akb studio rule <studio> [--text <text> | --file <path>] [--revision <n>]`

In a workspace-bound session, refresh with `akb update` and read
`$WILDCRANE_STUDIO_RULES_DIR/<studio>.json` (`{ rule: string, revision: number }`).
Use the snapshot revision when saving. If the save conflicts, refresh and merge
against the new snapshot before trying again.

In a terminal, omit `--text` and `--file` to print `Revision: <n>` and the current rule.
Either write option saves the rule and prints the new revision. Pass empty text or an
empty file to clear the rule.

### `akb studio skills <studio>`

Terminal command that lists skill names and descriptions. Within an execution, it reads
the task's Studio snapshot. Outside an execution, it reads the current version.

### `akb studio file <studio> <path>`

Terminal command that prints a Studio text file, including `skills/<name>/<path>`, using
the same version selection as `studio skills`. An unknown file path fails with a diagnostic.

### `akb components [component...]`

Run without arguments for a compact list of built-in Preview Components, supported
Asset formats, preview requirements, and download availability. Pass component names
to print their usage in the requested order, for example `akb components Set Storyboard`.
An unknown name returns `unknown-component`.

### `akb raw components --studio <id> [--docs]`

Compatibility command that lists all supported components in registry order. Add `--docs` to print usage.
Every Studio uses the same component registry. An unknown Studio fails with a diagnostic.

```sh
akb raw components --studio coding --docs
```

## HTTP

Use the existing bearer credential, workspace access rules and response envelope.
Studio Preview entries are `{id, title?, description?}` in YAML order.
Residual `package.json` icon declarations and historical stored icon fields are silently ignored.
`title` and `description` are locale maps. Previously stored entries can still include
`instructions`. Task-defined Previews carry their own required `instructions`.

### `GET /v1/studios?workspace=<id>[&include=usage]`

Returns the existing paginated `{data, next, catalogVersion}`. Each entry exposes its Preview catalog. For example:

```json
{"id":"wf_example","previews":[{"id":"release-notes","title":{"en":"Release notes","zh":"更新说明"}}]}
```

Other existing Studio fields remain present. Existing authentication and workspace errors
still apply.

Studio and marketplace catalog entries expose `maturity` and any declared `category`,
`featuredPreviews`. Studio and marketplace details, readable task Studio versions, and marketplace
install and uninstall responses carry the same metadata. Entries expose
the English or default text as `description` and `when`, with translations in `summaries`.
With `include=usage`, each workspace entry includes `taskCount`, the number of visible
tasks created with the Studio across projects in the requested workspace, including
archived tasks.

```sh
curl -H 'Authorization: Bearer <credential>' 'https://api.ai4kanban.dev/v1/studios'
```

### `GET /v1/studios/{id}`

Returns existing Studio metadata, `version`, complete `files`, and the same
`previews` as the list. `diagram` is `null`, because there is no Agent graph.
`files` includes the existing generated `version.json`. Inaccessible IDs retain `not_found`.

```sh
curl -H 'Authorization: Bearer <credential>' 'https://api.ai4kanban.dev/v1/studios/wf_example'
```

### `GET /v1/tasks/{id}/studio`

Returns the task's Studio, including the current or requested version and complete
files with any skill tree. The `previews` array lists the Studio catalog in YAML order
followed by task-defined Previews with their required `instructions`. If an ID appears
in both, the Studio entry takes precedence. The Runner saves the Studio version at
execution start and uses that snapshot for continued work.

### `POST /v1/studios`

Input is `{files: {<relative path>: <text>}, workspace?}`; metadata is read from
`files["STUDIO.md"]`. Return the existing Studio publication result and version, HTTP 201.
Send `Idempotency-Key` for safe retries. `studio-create.json` contains that complete input.

```sh
curl -X POST -H 'Authorization: Bearer <credential>' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: release-notes-1' --data-binary @studio-create.json \
  'https://api.ai4kanban.dev/v1/studios'
```

### `PATCH /v1/studios/{id}`

Input is `{files, expectedVersion}` plus the existing optional workspace scope. All files
are replaced together. Return the existing publication result and new version, HTTP 200.
`studio-update.json` contains the complete files and the last read `expectedVersion`.

```sh
curl -X PATCH -H 'Authorization: Bearer <credential>' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: release-notes-2' --data-binary @studio-update.json \
  'https://api.ai4kanban.dev/v1/studios/wf_example'
```

Both writes validate `description` and catalog metadata in `files["STUDIO.md"]` and retain `bad_request` for malformed definitions, invalid paths or missing
fields, `payload_too_large` for existing limits, `version_conflict` for moved baselines,
and `operation_reused` for a key naming another payload. Existing authentication,
authorization, read-only and quota rules still apply. Errors identify the offending
Studio file and, its field path and source line. A failed write changes no version.

## Execution boundary

Until task-specific review plans are introduced, a task uses the existing single
task review: instructions and requested drafts are reviewed together, then the ordinary
task context completes the approved work. It uses no Preview Agent, role session or
per-Preview stage state. No-preview tasks still reach that review; absent `land` does not
mean automatic completion. Delivery completion keeps the existing commit/branch evidence
for software tasks. Draft edits invalidate the affected current task review through the
existing revision checks; approval remains a user action.

The saved task, current execution ownership, discussion, files and approved requirements
are the continuation source. Independent memory is neither injected nor automatically
updated. A stopped or outdated execution cannot submit; a missing session requires an
explicit takeover rather than an automatic replacement session.

## Marketplace files

The built-in Carousel Post Studio (`wf_builtin_carousel_post`) is omitted from
`GET /v1/marketplace/studios` and `GET /v1/studios`. Its detail URLs, marketplace
install and clone requests, task creation with that ID, and start requests for
open Goals that use it return `404 not_found`.

### `GET /v1/marketplace/studios?workspace=<id>`

Returns `{data, next}`. Each entry includes the catalog metadata, its installation
status in the workspace, and `previews: [{id, title?}]` in YAML order.
Titles are localized maps.

### `POST /v1/marketplace/studios`

The existing `{slug, files, dry_run?}` input accepts the complete Studio, including its optional skill tree. It validates
`description` and catalog metadata in `files["STUDIO.md"]` with the same rules and keeps the marketplace file rules, creator permission and existing publication
result. Invalid files return `bad_request` or `payload_too_large`; access errors stay as-is.

```sh
curl -X POST -H 'Authorization: Bearer <credential>' -H 'Content-Type: application/json' \
  --data-binary @marketplace-studio.json 'https://api.ai4kanban.dev/v1/marketplace/studios'
```

### `GET /v1/marketplace/studios/{id}`

The detail result includes the full Studio Preview catalog in `previews`, with the same entry
shape as `GET /v1/studios/{id}`. The `diagram` is `null`. Inaccessible IDs retain `not_found`.

```sh
curl -H 'Authorization: Bearer <credential>' \
  'https://api.ai4kanban.dev/v1/marketplace/studios/wf_builtin_coding'
```

### `GET /v1/studios/{id}/readme?workspace={workspaceId}&lang={languageTag}`

Read the current Studio's user guide. Marketplace listings can be read before installation.
A workspace Studio must belong to the requested workspace. A root `README.md` or
`README.<locale>.md` can embed package images from `screenshots/<name>.png|jpg|jpeg|webp`.

Nonblank documents match the exact language tag case-insensitively, then the base language,
then the unsuffixed file. The same order applies to legacy ABOUT when no README matches.
The response is `{ readme: { filename, lang, markdown, images } | null }`.
`images` maps referenced package paths to bitmap data URLs. `lang` is null for an
unsuffixed document.

For a runnable example, put its task request in a top-level `text` code block.
An image immediately after the block appears beside the example on desktop.

### `POST /v1/marketplace/studios/{id}/clone`

Copies the complete definition and resources using the existing optional
`{workspace, name}` input, permission and idempotency rules. Returns the existing new
Studio result, HTTP 201. MCP files make cloning fail with
`bad_request`, as does a source without the required sections. Missing source IDs remain
`not_found`. Cloning creates no Agent configuration.

```sh
curl -X POST -H 'Authorization: Bearer <credential>' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: coding-copy-1' -d '{"name":"My coding studio"}' \
  'https://api.ai4kanban.dev/v1/marketplace/studios/wf_builtin_coding/clone'
```

## Existing task groups and migration

Official Studios and examples now declare Preview metadata in YAML frontmatter and use
Markdown for Preview guidance. Keep Preview IDs stable when updating a definition.

Convert old agent sections and selections through the one-time ID mapping. Preserve all
body content, source order, Sets, asset/version references and review history. Merge sections
mapped to one ID in source order and wrap them in one closed Preview block. Unmapped historical
results retain stable task-local historical IDs and existing localized labels in card metadata,
solely for display. Normal authoring cannot create new historical IDs. Reuse the same mapping
on reruns and stop ambiguous active tasks for review; migration never starts execution.

CLI create/pull/push, HTTP read/create/update and marketplace publish/clone preserve full
STUDIO.md, display maps and linked resources in the version fingerprint. Normal reads have
no H2/icon-comment, old directory or role execution fallback. Title edits retain the
same selected ID, reading position and file grouping. Existing approval consistency holds.

### Cutover history

The production cutover is complete. Current task and Studio APIs read and write the
converted data. Historical Preview IDs, task decisions and artifact versions stay
available through the usual reads. See the [deployment record](../deploy.md#single-studio-cutover-820-and-873)
for migration receipts and retirement details.

## Published packages

Studio publication accepts the existing JSON file map. The expanded ZIP may contain
up to 10 MiB in total and 2 MiB per file. Limits use UTF-8 bytes and the original
bytes of marketplace screenshots. An oversized file or package returns
`413 payload_too_large` naming the limit.

| Endpoint | Result |
| --- | --- |
| `GET /v1/studios/{id}?view=metadata` | The current version, Previews and its package reference. |
| `GET /v1/tasks/{id}/studio?view=metadata[&version={version}]` | The task's current or specified version, with current and historical Previews. Deleted Studio handling is unchanged. |
| `GET /v1/studios/{id}/versions/{version}/package` | ZIP for a readable Studio version. |
| `GET /v1/tasks/{id}/studio/versions/{version}/package` | ZIP for the task's Studio version, using task read permission. |

A package reference contains `version`, `filesSha256`, `zipSha256`, `zipBytes`
and an authenticated API-relative `downloadUrl`. Downloads return
`application/zip`, `Content-Length`, the quoted ZIP digest as `ETag` and
`Cache-Control: private, no-store`. Missing or inaccessible versions return
`404 not_found`. An unavailable registered object returns `503 service_unavailable`.
Omit `view` for the original JSON response with files.

Runners bind an execution to the version selected during preparation and validate
the ZIP and file digests before caching it. Other tasks on the machine can reuse
that version after confirming its metadata with Cloud.
Catalog-only fields and `## Workflow`/`## Delivery` section heading mappings use `catalog.json` for compatibility with
older Runners (published runtime `STUDIO.md` maps those headings to `## Work`/`## Land`). Reading or pulling a Studio restores the declared fields and headings to `STUDIO.md`. Follow-up
admission rules stay in the `STUDIO.md` body.
