# Software implementation

- **Workspace**: Reuse the saved workspace on resume. For new work, Coding Studio prepares a task branch and worktree for managed Git deliveries with a starting commit, separate base and work copies for projects without Git, or the target checkout for in-place Git delivery, including before its first commit.
- Restore approved inputs as needed. Match approved desktop and mobile changes using the target branch for surrounding UI. Implement and document approved APIs and write matching migrations.
- Run affected tests and required checks. Record passing commands and what they covered on the task or in the final run result. Commit only task changes on the target branch for in-place delivery or the saved task branch for a worktree. Preserve existing staged and unstaged edits.
