# STUDIO.md

A Studio is a reusable workbench for one kind of recurring deliverable, defined in a plain folder centered on `STUDIO.md`.

While an **Agent Skill** (`SKILL.md`) defines how to automate a procedure, a **Studio** composes scoped Skills, references, scripts, and visual **Preview** checkpoints into an end-to-end human-in-the-loop workflow — so you inspect real intermediate or finished outputs and refine them in chat instead of answering abstract terminal questions. Browse real examples in the [Studio Gallery](https://wildcrane.ai/studios).

## Directory layout

Keep a Studio in its own folder with `STUDIO.md` at the root. All other files are optional and referenced by relative path:

```text
my-studio/
├── STUDIO.md                   # Required: metadata, workflow, and Preview guidance
├── skills/<name>/SKILL.md      # Scoped Agent Skills (agentskills.io specification)
├── references/                 # Linked guides, schemas, rubrics, and examples
├── scripts/                    # Standalone scripts and optional buildPreviews hook
├── frames/<viewer>/            # Reusable custom HTML Preview Frame (offline bundle)
├── art/                        # Optional Studio cover and OG artwork
└── package.json                # Optional wildcrane.cover and wildcrane.ogImage paths
```

WildCrane accepts up to 500 files per Studio, 2 MiB per file, and 10 MiB total using safe relative UTF-8 paths (no `..` segments or reserved names).

## Create the definition

Put `STUDIO.md` at the root of the Studio folder. YAML frontmatter declares metadata and optional Previews (YAML key order sets Preview order); Markdown H2 sections define how tasks run, what reviewers check, and how outputs are delivered.

```markdown
---
name: Release notes
description:
  en: Draft release notes from changes shipping with a release.
  zh: 根据本次发布变更起草并审阅发布说明。
needsArtifact: true
previews:
  draft:
    title:
      en: Release notes draft
      zh: 发布说明草稿
    description:
      en: Review the draft before delivery.
      zh: 交付前审阅正文。
---

## Workflow

Read the changes shipping with this release and group user-visible changes by topic.

## Delivery

Save the approved draft to `release-notes.md` in the project folder and record its path.

## Previews

### draft

Show the complete Markdown draft as an `<Asset>` with links to the changes it describes. Check that breaking changes and user impact are accurate.
```

If a Studio needs no Previews, omit `previews` and the `## Previews` section.

### Frontmatter fields

Frontmatter uses a strict schema — only declared keys are accepted, and YAML aliases are not supported.

| Field | Required | Format & purpose |
| --- | --- | --- |
| `name` | Yes | Non-empty display name of the Studio. |
| `description` | Yes (new Studios) | What this Studio delivers. Write a plain string in the user's language by default, or a map keyed by unique BCP 47 language tags (`en`, `zh`, `es`, …) for translations. |
| `names` | No | Map of BCP 47 language tags to localized display names (for example `{ zh: 编程化视频 }`). |
| `previews` | No | Ordered map of outputs needing human judgment. Each key is a stable Preview ID (lowercase letters, digits, and dashes) with localized `title` and `description` maps (`en` and `zh` required for workspace Studios). |
| `buildPreviews` | No | Local shell command (for example `node scripts/build-previews.mjs`) run from the Studio root during `akb task validate <id>` to compile structured outputs into HTML Preview bundles. |
| `needsArtifact` | No | Boolean (default `false`). When `true`, delivery records each final delivered file or folder path. |
| `category`, `maturity`, `featuredPreviews` | No | Optional gallery catalog fields: `category` (`writing`, `audio-video`, `software-web`, `games-interactive`, `platform-tools`), `maturity` (`experimental` or `stable`), and `featuredPreviews` (1–3 declared Preview IDs). |
| `prompts` | No | Optional list of 1–5 starter prompt templates shown when starting a goal in this Studio. Each item declares non-blank `label` and `text` as a plain string or BCP 47 language tag map; bracketed `[placeholder]` text is auto-selected on click. |

### Markdown sections

- **`## Workflow`** (Required): Describe the workflow, bundled Skills or scripts, hosted AI tools (`akb tool`), and when to use each. Must appear once and be non-empty.
- **`## Delivery`** (Required): State final verification checks, where to deliver finished files (the requested destination or a project subdirectory by default), and paths or rebuild commands to record. Must appear once and be non-empty.
- **`## Previews`** (Optional): Define Previews only for outputs needing human judgment, not every intermediate step. Write one `### <preview-id>` subsection per declared Preview stating what to show, which [Preview components](/docs/previews) or [Preview frames](/docs/preview-frames) to use, what the reviewer should check, and any optional Preview Memory policy.
- **`## Setup`** (Optional): Omit unless the Studio has real prerequisites. Document required choices, optional defaults, and local tool or credential checks. Loaded on demand.
- **`## Planning`** (Optional): Omit for simple Studios. Define when to split independent deliverables into a Group Task (pilot first, `blocked_by` to parallel subtasks) versus keeping a coupled deliverable in one task, how to select `--previews` by starting point (creating from scratch vs. revising an existing artifact, skipping upstream drafts unless redoing upstream choices), and when dependent Previews require `--mode confirm`.
- **`## Follow-up`** (Optional): Omit by default — omitting it disables follow-up proposals and post-archive reflection. Place after `## Delivery` (before `## Previews`, if any) with `Allow:` and `Avoid:` lists for domain-specific admission rules. Read on demand and excluded from normal task and planning context.

Existing Studios using `## Work` and `## Land` remain compatible during transition, but do not mix `## Workflow`/`## Work` or `## Delivery`/`## Land` in the same file.

## Add supporting files

- **References and scripts**: Link guides, schemas, or examples with relative paths inside the Studio folder. Put standalone operations in `scripts/`.
- **Scoped Agent Skills (`skills/<name>/SKILL.md`)**: Bundle task-specific Skills under `skills/<name>/SKILL.md` following the [Agent Skills specification](https://agentskills.io/specification) — `name` must match the folder name (1–64 lowercase letters, digits, and single hyphens), with `description` and optional `license`, `compatibility`, `metadata`, and `allowed-tools`. Each Studio loads only its own Skills instead of crowding one global context. When importing a third-party Skill, copy it at a fixed revision and record its source URL and revision in `metadata`.
- **Hosted AI tools (`akb tool`)**: WildCrane provides built-in image, voice, and audio tools without separate provider keys. Run `akb tool --help` and `akb tool <command> --help` to see available commands and document when to call them in `## Workflow`.
- **Built-in Previews and custom Preview Frames**: Start with built-in [Preview components](/docs/previews) (`Asset`, `Set`, `Compare`, `Storyboard`) and preset frames (`responsive`, `responsive-full`, `motion`). When review needs domain-specific UI (such as a shot-by-shot script and audio panel), bundle an offline HTML viewer in the Studio using `window.wildcranePreview` (see [Preview frames](/docs/preview-frames)) and optionally separate structured data from UI with `buildPreviews`. During `akb task validate <id>`, the hook runs from the Studio root with `AKB_TASK_ID`, `AKB_CARD_FILE`, `AKB_ASSET_DIR`, `AKB_PROJECT_DIR`, and `AKB_STUDIO_DIR`; read only from those paths (using `AKB_PROJECT_DIR` read-only to validate `project:<rel-path>` references), write outputs to `AKB_ASSET_DIR`, run offline without external credentials, keep repeat runs safe without mutating source files, and exit nonzero with an actionable error on `stderr` when inputs are invalid.
- **Preview Memory**: Leave memory out by default. When confirmed lasting preferences improve future tasks, add a short [Preview Memory](/docs/memory#preview-memory) policy under `## Previews` or `### <preview-id>` using `previews/<studio-id>/<preview-id>/{project,workspace}/` (see `$WILDCRANE_DOCS_DIR/memory.md`). Ordinary tasks only read memory on demand; background conversation review retains confirmed rules.
- **Offline session cache paths**: Inside WildCrane agent sessions, read bundled Studio files from `$WILDCRANE_STUDIO_DIR`, product docs and Preview Component guides from `$WILDCRANE_DOCS_DIR`, and board guides from `$WILDCRANE_GUIDES_DIR`.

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

## Validate and publish

Run these commands from a project connected to the workspace where you want to use the Studio.

Create a new Studio:

```sh
akb studio validate ./release-notes
akb studio create ./release-notes --request-id create-release-notes
akb studio list
```

Update an existing Studio (keep the `version.json` file written by `pull` unchanged; publishing updates the workspace Studio while existing tasks retain their pinned version):

```sh
akb studio pull <studio-id> ./release-notes
# edit files in ./release-notes
akb studio validate ./release-notes
akb studio push ./release-notes --request-id update-release-notes
```

> [!TIP]
> To start from an existing definition, run `akb studio clone <studio-id> <folder>` and edit the copy. You can also use the built-in **Studio Builder** in the Web Console to design, draft, run a sample trial, and publish a Studio interactively.
