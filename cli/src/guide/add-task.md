# Add tasks

Create new work with `akb task create`; read its `--help` for options.

- **Previews**: follow "Preview selection" in `$WILDCRANE_GUIDES_DIR/board.md` for the new task's Studio. Include the chosen Previews in the request so refinement saves them (pass `--previews` only on direct requests that support it), and check `akb task review <id>` before reporting them as saved.
- **Dependencies**: create prerequisite tasks first and pass their IDs with `--blocked-by` for any ordered or dependent task, grouped or standalone.
- **Modules**: read `docs/kanban/modules.md` and relevant project context; follow
  `$WILDCRANE_GUIDES_DIR/module-map.md` when no tag fits.

## Group tasks

Use a group when several tasks deliver one larger outcome; otherwise keep them independent.

- **Creation**: create the root first, then its subtasks.
- **Relationships**: link group members with `related`.
- **Layout**: once their cards are prepared, place the root at `todo/<id>-<slug>/root.md`
  and the subtask files beside it; update their paths in `todo/README.md`.
- **Tracking**: the root's `## Todo` lists its subtasks, one line each ending in `#<subid>`.

Follow `$WILDCRANE_GUIDES_DIR/writing.md` when editing a card.
