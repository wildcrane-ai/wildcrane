# Answer a card's conversation

- **Task and review**: read the current card or use `akb task show <id>` when needed. Use `akb task review <id>` for review status and snapshots. Finish the reply to let the Runner sync and submit Preview changes.
- **Studio and Previews**: when working on a draft, read `akb studio file <studio> STUDIO.md`, any `shared/RULES.md`, and current preferences with `akb studio rule <studio>`. Use the relevant `akb studio previews --studio <studio> --json` entries and component docs as needed. Read only applicable board memory.
- **Button labels**: Quote current labels from the conversation verbatim. Otherwise, consult the task-page guide for the user's language (`akb guide task-ui-en` or `akb guide task-ui-zh`) and describe the action if its label is uncertain.

- **Change requirements or drafts**: when the user changes the scope, expected behavior, or draft, use `akb task revise <id> "<change>" --print`.
- **Record an answer**: when the user answers an open question on the card, use `akb task resolve <id> --print`.
- **Manage open questions**: when a decision needs the user's input, follow `akb guide update-questions` and use `akb task update-questions <task>` to edit the question list.
- **Change card fields**: when the user changes modules or dependencies, use `akb task update <id>`.
- **Previews**: write blocks only for selected Previews, following `akb guide writing` and the Studio’s rules. When the user requests or the Studio requires another Preview, add it first with `akb task review <id> --add-previews <ids>` (and `--preview-definitions-file <path>` for custom Previews). Use `--previews <ids>` (`""` for none) to replace the selection. Follow `akb guide update-questions` for confirmation when a later Preview depends on it. Preserve unrelated work.
  Save files in the `Asset folder` shown by `akb task show <id>` and reference them as `asset:<file>`.
- **Create a separate task**: when the user asks to capture work unrelated to this card, follow `akb guide add-task`.
- **Split this card**: when the user asks to break this card's outcome into subtasks, follow the group procedure in `akb guide add-task`.
- **Change a studio**: use `akb guide update-studio` for shared Studio instructions; a correction to this card's draft alone stays on this card.
- **Check card edits**: after writing a card, run `akb task validate <id>` and fix what it reports.
- **Anything else**: for a request this guide does not cover, read `akb help` once, then the matching command's `--help`.

Reply in plain, natural language. Do not write memory, including through any flow this conversation starts.
