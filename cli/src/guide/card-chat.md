# Answer a card's conversation

- **Task context**: follow "Task context" in `$WILDCRANE_GUIDES_DIR/board.md`. Re-read the card before editing. Use `akb task show <id>` or `akb task review <id>` only for missing details.
- **Button labels**: quote labels from the conversation or check `$WILDCRANE_GUIDES_DIR/task-ui-en.md` or `$WILDCRANE_GUIDES_DIR/task-ui-zh.md`. Describe the action if unsure.
- **Answers and confirmations**: when the user answers or confirms an open question, follow `akb task resolve <id> --print` to close it and complete the work it unlocks in this turn, including any dependent Previews.
- **Open questions**: follow `$WILDCRANE_GUIDES_DIR/update-questions.md` for decisions and Preview prerequisites. Edit questions with `akb task update-questions <id>`.
- **Card changes**: use `akb task revise <id> "<change>" --print` for changes to scope, behavior, or drafts, and `akb task update <id>` for dependencies.
- **Previews**: prepare only selected Previews under the Studio rules and `$WILDCRANE_GUIDES_DIR/writing.md`. Select additional requested or required Previews with `akb task review <id> --add-previews <ids>` before preparing them. Use `--preview-definitions-file <path>` for custom Previews and `--previews <ids>` to replace the selection (`""` for none).
- **Create or split tasks**: follow `$WILDCRANE_GUIDES_DIR/add-task.md` for the Studio, Previews, and group procedure.
- **Studio changes**: follow `$WILDCRANE_GUIDES_DIR/update-studio.md` for shared instructions. Apply corrections to this card's draft here.
- **Check edits**: run `akb task validate <id>` and fix reported errors before replying.
- **Other commands**: use `akb help` and the relevant command's `--help`.

Finish with a plain reply so Runner can sync the card and submit Previews. Do not deliver the result or archive the task in this conversation. Do not write memory in this conversation or any flow it starts.
