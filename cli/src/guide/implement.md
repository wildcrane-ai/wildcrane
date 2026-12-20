# Implement the approved requirements

Build the approved requirements without reopening settled decisions or unrelated questions.
Follow the current Studio's Workflow instructions.

For a task, build and verify in the task's saved, authorized workspace. Use the normal task
execution flow if the workspace is unavailable. Before editing, re-read the card on disk and check
the approved requirements and inputs. For missing Cloud task details, use `akb task show <task>`.
Read the saved chat or use `akb task chat <task>`. Apply relevant clarifications within the approved scope.
On resume, verify saved progress and reread inputs whose versions changed or whose context is missing.
When answers update the approved requirements, verify existing work against them and continue
in the same workspace.
Check off completed Todo items and follow `$WILDCRANE_GUIDES_DIR/writing.md` when updating a Preview.

Do not push, publish, or deploy unless the approved requirements explicitly call for the action.

- **Verification**: run required and minimal representative checks, reuse valid results, distinguish defects from environment or tool limits, stop retries that add no evidence, and finish when acceptance is proven.
- **Authorization**: carry approval for necessary in-scope operations across tools and stages without asking again.
- **Blockers**: resolve routine problems and continue independent work. If a required item cannot be completed in the current stage or a decision exceeds the approved scope, record an open question with attempts, impact, and recommendation using `$WILDCRANE_GUIDES_DIR/update-questions.md` and pause the affected work.
- **Defer**: follow `$WILDCRANE_GUIDES_DIR/follow-up.md` for unrelated work and keep it from blocking the task.
- **Decisions**: record material, reversible build decisions under `## Worth noting after implementation`.
