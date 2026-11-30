# Implement the approved requirements

Build the approved requirements without reopening settled decisions or unrelated questions; without a card, create none.

Before editing a Cloud task, use `akb task show <task>` to find its card, frozen requirements,
approved inputs, Studio instructions and configuration. Read the saved chat or use
`akb task chat <task>`. Apply relevant clarifications within the approved scope.
On resume, verify saved progress and reread inputs whose versions changed or whose context is missing.
Follow `akb guide writing` when updating a Preview.

For Git deliveries, adapt the approved work to the current target branch and preserve its
behavior and removals unless the task's core intent requires changing them. Stop the
affected work and use `akb guide update-questions` only if those changes conflict with the
task's core intent.

Do not push, publish or deploy.

For a managed Implement phase, save the checked work in the delivery workspace for Land.
In Land, verify the saved results and follow the Studio's delivery conditions. Follow
`akb guide archive` once delivery is verified. A local task handles delivery and archive in one run. Record delivery even when the task has no Preview blocks.

- **Verification**: run required and minimal representative checks, reuse valid results, distinguish defects from environment or tool limits, stop retries that add no evidence, and finish when acceptance is proven.
- **Authorization**: carry approval for necessary in-scope operations across tools and stages without asking again.
- **Blockers**: resolve routine problems and use `akb guide update-questions` only for user-action blockers or out-of-scope decisions, stating attempts, impact and recommendation while continuing independent work.
- **Defer**: follow `akb guide follow-up` for unrelated work and keep it from blocking delivery.
- **Decisions**: record material, reversible build decisions under `## Worth noting after implementation`.
