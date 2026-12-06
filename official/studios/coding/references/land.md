# Software landing

- **Working directory**: Run Land from the project root. Locate the implementation workspace with `akb task inspect <task>` if needed.
- For a project copy, compare work with base. Apply only changed paths. Back up originals to `.akb/backups/<id>/<relative-path>` before overwriting or deleting them and preserve existing backups on retry. Merge concurrent edits and ask about unresolved conflicts.
- For Git deliveries, [check both checkouts](implement.md#check-a-saved-git-checkout). Confirm the target branch and any saved base in the delivery record at `<board>/deliveries/<delivery-id>.json`, then verify the refs and their ancestry with Git.
- For a Git worktree, verify the Implement commit on the saved task branch. Compare both branches from the saved base against the approved intent before merging. Preserve current target behavior and removals unless the approved intent changes them. Review both diffs and the merged result for lost changes, regressions, duplication and restored removals.
- For in-place Git delivery, verify the recorded Implement commit on the target branch. Record the full landing commit and branch for every Git delivery.
- Reuse passing Implement checks from this session that still apply; reread saved records only when context is missing. If target changes, file application or conflict fixes invalidate a result, run the smallest checks covering the affected behavior.
- **Archive**: Record the outcome and confirm the archive for this delivery with `$WILDCRANE_GUIDES_DIR/archive.md`.
- **Cleanup**: After archive confirmation, Coding Studio removes this delivery’s saved workspace and its empty parent directories. For Git, it verifies the landing commit and task branch tip on the target branch before removing the clean worktree and deleting the task branch.
- **Incomplete cleanup**: Report what remains and keep the confirmed archive. Retry the same Land run to continue its cleanup.
