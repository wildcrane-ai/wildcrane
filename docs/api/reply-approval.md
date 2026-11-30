# Retired reply approval

Pending reply approval requests are cancelled at the Preview approval cutover. Committed decisions, frozen snapshots and asset versions remain available through the task's history.

The former `POST /v1/tasks/{id}/decisions` and `POST /v1/runner/jobs/{id}/approve` write routes return `410 preview_approval_retired`. A task reply uses open questions to confirm a prerequisite Preview. Prepared tasks start through Execute.

See [task Preview review](task-review.md) and the [cutover](../deploy.md#preview-approval-cutover-w-1357).
