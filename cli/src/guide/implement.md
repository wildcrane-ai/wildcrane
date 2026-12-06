# Implement the approved requirements

Build the approved requirements without reopening settled decisions or unrelated questions.
Follow the current Studio's Work instructions.

Use the supplied task and delivery context. Before editing, re-read the card on disk and check
the approved requirements and inputs. For missing Cloud task details, use `akb task show <task>`.
Read the saved chat or use `akb task chat <task>`. Apply relevant clarifications within the approved scope.
On resume, verify saved progress and reread inputs whose versions changed or whose context is missing.
When answers update the approved requirements, verify existing work against them and continue
in the same delivery workspace.
Follow `$WILDCRANE_GUIDES_DIR/writing.md` when updating a Preview.

Do not push, publish or deploy.

- **Verification**: run required and minimal representative checks, reuse valid results, distinguish defects from environment or tool limits, stop retries that add no evidence, and finish when acceptance is proven.
- **Authorization**: carry approval for necessary in-scope operations across tools and stages without asking again.
- **Blockers**: resolve routine problems and use `$WILDCRANE_GUIDES_DIR/update-questions.md` only for user-action blockers or out-of-scope decisions, stating attempts, impact and recommendation while continuing independent work.
- **Defer**: follow `$WILDCRANE_GUIDES_DIR/follow-up.md` for unrelated work and keep it from blocking delivery.
- **Decisions**: record material, reversible build decisions under `## Worth noting after implementation`.
