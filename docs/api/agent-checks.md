# Agent-owned checks

Agents verify requirements and outputs, then explicitly record delivery. Process exit alone does not complete a task.

## Inspect and report

`akb task show <task>` reads task details, card body, asset path, and saved local build state without starting work; `akb task validate <id>` explicitly checks card format and assets. Findings do not silently repair or approve work.

`akb task show <task>` prints `Project` when present, the absolute `Asset folder` for a local or locally linked task, local build details (`Status`, `Directory`, `Work branch`, `Target branch`, `Base commit`, `Completed steps`, `Landing`) when present, and each custom Preview's titles, components and instructions. Use `akb run list` and `akb run log` for local run history.

For a direct-start goal, `akb task show <task>` lists the Runner's saved read-only file under `Source discussion` when available.

Use `akb task review <task>` for selected Previews, stage states, pending approvals and saved snapshots. The output distinguishes an unset selection from an explicit empty selection. Work only on the stages assigned to this execution. Sync body and assets before reporting a node `done` to freeze its evidence. A dependency between review nodes waits for user approval. Dependencies involving a `kind: "work"` node wait for completion.

```sh
akb task review W-818
akb task review W-818 --add-previews script
```

Only an authorized user decision approves a version. Questions, process exit, synchronization and resume never substitute for it. Revise an approved node before changing its output; affected descendants lose authorization while independent approvals remain.

## Delivery and recovery

- **Ownership**: task access, execution leases, stop/cancel and assignment checks revoke stale writers; asset paths remain constrained to the task.
- **Evidence**: stale decisions cannot advance work; duplicate decisions and equal delivery receipts are idempotent.
- **Checks**: run relevant repository checks and verify the approved outputs before `akb task archive`; stage completion does not replace merge or delivery records.
- **Cutover**: [task review deployment and rollback](task-review.md#deployment-and-rollback) replaces the former per-agent stage commands and recovery procedure. Historical evidence stays readable.
