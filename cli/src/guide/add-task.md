# Add tasks

Create new work with `akb task create`; read its `--help` for options. When setting `--previews` or supplying custom Preview definitions on a request, follow "Preview selection" in `akb guide board`.

- **Dependencies**: create prerequisite tasks first and pass their IDs with `--blocked-by` for any ordered or dependent task, grouped or standalone.
- **Modules**: read `docs/kanban/modules.md` and relevant project context; follow
  `akb guide module-map` when no tag fits.

## Group tasks

Use a group when several tasks deliver one larger outcome; otherwise keep them independent.

- **Creation**: create the root first, then its subtasks.
- **Relationships**: link group members with `related`.
- **Layout**: once their cards are prepared, place the root at `todo/<id>-<slug>/root.md`
  and the subtask files beside it; update their paths in `todo/README.md`.
- **Tracking**: the root's `## Todo` lists its subtasks, one line each ending in `#<subid>`.

Follow `akb guide writing` when editing a card.
