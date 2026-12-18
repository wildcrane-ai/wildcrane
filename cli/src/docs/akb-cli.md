# akb CLI

Use `akb` to inspect WildCrane tasks, manage Studios and look up the guides used by your agents.

## Install and find help

The standalone npm package is `wildcrane`. If you already installed the WildCrane plugin, you may already have the CLI.

```sh
npm install -g wildcrane@latest
akb --version
akb help
akb task --help
```

Run commands from your project folder so `akb` can find its board. Use `--dir <project-folder>` from elsewhere or `--board <board-folder>` to point at a specific board. Commands that support `--json` return structured output.

## Inspect a task

Replace `<task>` with a task number or key from your board. Running `task chat` with only the task ID reads the discussion.

```sh
akb task list
akb task show <task>
akb task review <task>
akb task chat <task>
```

`task show` displays the requirements, review state and references. `task review` shows the selected Previews and review stages. See `akb task --help` for commands that change task state.

## Browse the reference

Agent sessions provide read-only Markdown files. Open these paths using the cache directories supplied in the session context.

| Path | Contents |
| --- | --- |
| `$WILDCRANE_DOCS_DIR/index.md` | Product documentation, including `studio-md.md` and `memory.md`. |
| `$WILDCRANE_DOCS_DIR/components/index.md` | Preview formats and component usage, including `Asset.md` in the same directory. |
| `$WILDCRANE_GUIDES_DIR/<topic>.md` | Workflow guides such as `board.md` and `add-task.md`. |
| `$WILDCRANE_STUDIO_DIR/STUDIO.md` | The current task's Studio instructions and links to its files. |

Run these commands in a terminal.

| Command | What it helps you do |
| --- | --- |
| `akb studio list` | Find available Studios and their IDs. |
| `akb studio file <studio> STUDIO.md` | Read the definition of an available Studio. |
| `akb studio validate <folder>` | Check a local Studio definition and its references. |
| `akb tool capture <paths...> -o <dir>` | Render static `.tsx` or `.html` previews to PNG offline and report diagnostics. |
| `akb components` / `akb components Asset` | List formats or open a component's usage guide. |
| `akb guide board` / `akb guide add-task` | Read the board conventions or task-creation guide. |
| `akb memory --help` | Run [memory maintenance](/docs/memory#commands) (`review`, `describe-project`, `prune`) or read global memory rules. |
| `akb project list` / `akb workspace list` | Find projects or workspaces visible to your account. |

The top-level commands are grouped by what they work on.

| Area | Commands |
| --- | --- |
| Tasks and boards | `task`, `board`, `memory`, `delivery`, `run` |
| Projects and workspaces | `project`, `workspace` |
| Account and machine | `account`, `runner`, `agent`, `update`, `telemetry` |
| Studios and templates | `studio`, `template`, `tool` |
| Goals | `goal`, available in a WildCrane goal discussion |
| Reference | `help`, `guide`, `components` |

Use a command's `--help` to see options for your installed version.
