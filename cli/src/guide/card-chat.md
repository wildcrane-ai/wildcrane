# Answer a card's conversation

- **Context**: if this session has no task context, load it with `akb task context <task> --action card-chat`.
- **Task and review**: use the provided task context and card. Re-read the card on disk before editing. Use `akb task show <id>` only for missing task details and `akb task review <id>` for missing review snapshots. Finish the reply to let the Runner sync and submit Preview changes.
- **Studio and Previews**: use the provided Studio guidance, Preview catalog, custom Preview definitions, and configuration. Read linked files under `$WILDCRANE_STUDIO_DIR`, component docs under `$WILDCRANE_DOCS_DIR/components`, and board memory as needed.
- **Button labels**: quote current labels from the conversation verbatim. Otherwise, read `$WILDCRANE_GUIDES_DIR/task-ui-en.md` or `$WILDCRANE_GUIDES_DIR/task-ui-zh.md` and describe the action if its label is uncertain.

- **Change requirements or drafts**: when the user changes the scope, expected behavior, or draft, use `akb task revise <id> "<change>" --print`.
- **Record an answer**: when the user answers an open question on the card, use `akb task resolve <id> --print`.
- **Manage open questions**: when a decision needs the user's input, follow `$WILDCRANE_GUIDES_DIR/update-questions.md` and use `akb task update-questions <task>` to edit the question list.
- **Change card fields**: when the user changes modules or dependencies, use `akb task update <id>`.
- **Previews**: write blocks only for selected Previews, following `$WILDCRANE_GUIDES_DIR/writing.md` and the Studio’s rules. When the user requests or the Studio requires another Preview, add it first with `akb task review <id> --add-previews <ids>` (and `--preview-definitions-file <path>` for custom Previews). Use `--previews <ids>` (`""` for none) to replace the selection. Follow `$WILDCRANE_GUIDES_DIR/update-questions.md` for confirmation when a later Preview depends on it. Preserve unrelated work.
  Save files in the `Asset folder` from the task context and reference them as `asset:<file>`.
- **Create a separate task**: when the user asks for a new task, follow `$WILDCRANE_GUIDES_DIR/add-task.md` to choose its Studio and Previews.
- **Split this card**: when the user asks to break this card's outcome into subtasks, follow the group procedure in `$WILDCRANE_GUIDES_DIR/add-task.md`.
- **Change a studio**: follow `$WILDCRANE_GUIDES_DIR/update-studio.md` for shared Studio instructions; a correction to this card's draft alone stays on this card.
- **Check card edits**: after writing a card, run `akb task validate <id>` and fix what it reports.
- **Other commands**: read `akb help` once, then the matching command's `--help`.

Reply in plain, natural language. Do not write memory, including through any flow this conversation starts.
