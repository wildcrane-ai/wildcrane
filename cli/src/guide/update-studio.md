# Update a studio

- **Studio files**: follow `$WILDCRANE_GUIDES_DIR/add-task.md` for a new Studio or changes to its files.
  Use `akb studio list` to find an available Studio that supports reviewing Studio definitions.
- **Current draft**: a correction to the current card’s deliverable follows `$WILDCRANE_GUIDES_DIR/card-chat.md`.
- **Configuration**: after `akb update` confirms the workspace configuration refresh, read `rule` and `revision` from `$WILDCRANE_STUDIO_RULES_DIR/<studio>.json`. Save confirmed preferences with `akb studio rule <studio> --file <path> --revision <revision>` and preserve other settings. On a conflict, refresh, reread and merge again. Empty text clears the Studio configuration. Save confirmed project defaults in `rules/config.md` and sync the board. Keep task-only choices on the task.
- **Scoped preferences**: Keep legacy Markdown or use a YAML frontmatter `preferences` list. Each entry has `text` and optional `key`, `projects` (Cloud project IDs), and `actions` (flow names such as `refine`, `chat`, `implement`). Omit a scope for all projects or actions. Use the same `key` to override a project default. Markdown outside the frontmatter remains a general preference.
