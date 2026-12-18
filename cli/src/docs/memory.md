# Memory

WildCrane stores durable project knowledge and Preview feedback as plain Markdown files under `memory/` in your board folder so future tasks reuse settled decisions without bloating every prompt.

The offline copy is `$WILDCRANE_DOCS_DIR/memory.md`.

## How memory works

- **Read-only during ordinary tasks**: planning, chat, and build runs only read memory. Background maintenance writes memory after a task is archived or removed, so passing ideas and abandoned alternatives do not stick.
- **Loaded on demand**: task sessions receive memory directory hints rather than the full contents of every file. Agents open only the files relevant to the current task or Preview.
- **Current request takes priority**: when saved memory conflicts with the user's current request or task facts, always follow the current request and task facts.

## WildCrane Preview Memory

Preview Memory captures lasting preferences, rules, and corrections tied to a specific Studio Preview — such as layout standards for UI mockups or tone rules for drafts — so reviewers do not repeat the same feedback on every task.

### Scopes and layout

Preview Memory lives under `memory/previews/<studio-id>/<preview-id>/`, using the Studio's and Preview's stable IDs, and splits into two scopes:

| Scope | Path | When to use it |
| --- | --- | --- |
| Project (default) | `memory/previews/<studio-id>/<preview-id>/project/` | Rules, habits, and corrections that apply only to the current project. |
| Workspace | `memory/previews/<studio-id>/<preview-id>/workspace/` | Preferences shared across every project in the same workspace. Write here only when the user explicitly confirms cross-project reuse. |

Project-scoped memory syncs only with its own project. Workspace-scoped Preview Memory syncs across projects in the same workspace so confirmed cross-project standards follow the Studio everywhere you use it.

### Reading order and conflicts

- **Read on demand**: open only relevant files under `project/` and `workspace/` when preparing the matching Preview.
- **Precedence**: the current request and task facts beat saved memory. Between saved scopes, project-level notes narrow or specialize workspace-level defaults for the current project.
- **Unresolved `.conflicts/`**: treat files under `.conflicts/` in either `project/` or `workspace/` as unresolved source material, never as confirmed rules.

### Configure a Studio policy

Leave Preview Memory out of a Studio by default. Add a short policy under a Preview heading in `STUDIO.md` only when confirmed feedback improves future tasks. Replace `<studio-id>` with the Studio's stable ID:

```markdown
## Previews

### draft

Show the complete draft as an Asset.

Read relevant files on demand from `previews/<studio-id>/draft/{project,workspace}/`. If saved memory conflicts with the user's current request or task facts, follow the current request and task facts. Treat `.conflicts/` as unresolved sources.
During conversation review, retain only explicitly confirmed lasting feedback in `project/`. Use `workspace/` only when the user explicitly confirms reuse across projects in this workspace.
```

> [!TIP]
> To apply one Preview Memory policy across all Previews in a Studio, place the path pattern `previews/<studio-id>/<preview-id>/{project,workspace}/` directly under `## Previews`. See [Write a Studio](/docs/studio-md) (`$WILDCRANE_DOCS_DIR/studio-md.md`) for full `STUDIO.md` structure.

## Project and planning memory

Alongside Preview Memory, each board maintains project-level records that stay scoped to that project:

| Path | What it stores | How it stays current |
| --- | --- | --- |
| `memory/agents/planner/planning.md` | **Decisions** (settled choices), **Rejections** (lasting constraints with reasons and task IDs), and **Redesign** (reusable design lessons). | Updated by conversation review, rejection review, and periodic pruning. |
| `memory/project.md` | User-facing summary of what the project is today: what it is, who it is for, problems it solves, and shipped features. | Rewritten in full by `describe-project`; manual edits do not last. |
| `memory/goal-suggestions.md` | 6–9 concrete, editable goal ideas tailored to the project, excluding open or recently archived work. | Rewritten in full by `describe-project`. |
| `memory/readme.md` | Short index of shipped user-facing work not yet covered by published docs, or links to the docs that cover it. | Pruned as published documentation catches up. |

Studios may also keep optional Studio-level notes under `memory/studios/<studio-id>/`.

## Automatic maintenance

WildCrane updates and trims memory in the background so files stay short and accurate:

- **Conversation review (`review-memory`)**: runs after tasks are archived. It reads each completed card, its `Worth noting` and `Overruled by the user` notes, chat, and review comments as one exchange, then writes only explicitly settled decisions, redesign lessons, and Preview Memory matching the Studio's policy. It honors "don't record this" requests and updates overturned notes in place.
- **Rejection review (`review-dismissals`)**: runs after tasks are removed with reasons. It records lasting user constraints under `Rejections` in `planning.md`, skipping one-off removals such as duplicates or deferrals.
- **Project summary (`describe-project`)**: rewrites `memory/project.md` and `memory/goal-suggestions.md` from the README, published docs, and code after shipped changes land.
- **Periodic pruning (`prune-memory`)**: runs periodically (default cadence: every 7 days) across project records and Preview Memory to condense related notes and drop duplicates, generic procedures, obsolete workarounds, and superseded entries while preserving `project/` and `workspace/` boundaries.

### Maintenance commands

The Runner triggers background maintenance automatically on linked boards. You can also run maintenance flows or inspect bundled memory rules with `akb memory`:

```sh
akb memory review --task <task:card...>
akb memory describe-project
akb memory prune
akb memory file competitors
```

| Command | What it does |
| --- | --- |
| `akb memory review --task <task:card...>` | Read archived tasks' cards and chats and record settled notes in memory. |
| `akb memory describe-project` | Rewrite `memory/project.md` and `memory/goal-suggestions.md` from the current project. |
| `akb memory prune` | Condense and prune project records and Preview Memory on the current board. |
| `akb memory file <name>` | Print a bundled global memory's `MEMORY.md` rules (for example, `competitors`). |

> [!NOTE]
> Board files live under `docs/kanban/memory/` in guide examples (managed boards store them in `.akb/kanban/memory/`). Run `akb memory --help` or see [akb CLI](/docs/akb-cli) (`$WILDCRANE_DOCS_DIR/akb-cli.md`) for options supported by your installed version.
