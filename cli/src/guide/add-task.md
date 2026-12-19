# Add tasks

Create new work with `akb task create "<request>" --studio <id>` (add `--related` to link an existing card; read `--help` for other options). Use `--title "<title>"` only when drafting the card file yourself in this session without starting planning.

- **Previews**: follow "Preview selection" in `$WILDCRANE_GUIDES_DIR/board.md` for the new task's Studio. Pass the selected IDs with `--previews` (use `""` for none) and use `--preview-definitions-file` for custom Previews. Check `akb task review <id>` before reporting them as saved.
- **Dependencies**: create prerequisites first and pass their IDs with `--blocked-by` for grouped or standalone tasks. Prerequisites hold execution while refinement proceeds.
- **Project context**: read relevant project files and `docs/kanban/memory/agents/planner/planning.md` before drafting.

## Group tasks

Use a group when several tasks deliver one larger outcome; otherwise keep them independent.

- **Creation**: create the root first, then its subtasks.
- **Relationships**: link group members with `related`.
- **Layout**: once their cards are prepared, place the root at `todo/<id>-<slug>/root.md`
  and the subtask files beside it; update their paths in `todo/README.md`.
- **Tracking**: the root's `## Todo` lists its subtasks, one line each ending in `#<subid>`.
- **Final delivery**: put consolidation or publication in a subtask and link its prerequisites with `blocked_by`.

Follow `$WILDCRANE_GUIDES_DIR/writing.md` when editing a card.
