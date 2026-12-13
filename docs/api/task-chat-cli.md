# Task chat from the CLI

Use the signed-in account and an existing task key, task ID, or number in a linked folder.

## Session context

```text
akb task context <task> --action <action> [--notes <text>]
akb goal context [--studio <id>]
```

`task context` prints the first-turn Markdown for `card-chat`, `refine`, `revise`, `resolve`,
`implement`, or `land`. The action is required. A Land session also accepts
`--action implement` for its Land prompt. Use `--notes` with a flow action to supply the current
request, answers, or extra notes. Use `--board` or `--dir` to choose the board.

The Markdown includes the guide, card, Review, Studio, and applicable configuration. It
includes the chat history, source discussion, and saved delivery information when available.
A pinned input manifest appears when the Runner has staged it for the current turn.
Reading context leaves task and delivery state untouched. Execution commands manage
authorization and workspace preparation.

`goal context` prints the discussion guide, installed Studio catalog, a saved Goal index in the
current host session, and the discussion history path when available. Pass `--studio <id>`
inside a goal discussion to print that installed Studio's versioned planning instructions,
available Previews, and applicable configuration.
Both commands prepare read-only local guides and product docs on demand. Task context also
prepares the task’s pinned Studio. The Markdown gives absolute paths for the current context,
including the workspace’s Studio configuration cache when the workspace is known.

Use `akb goal list` to refresh the index and `akb goal show <id>` to read the complete
Goal, including the outcome, acceptance criteria, and Preview configuration.

## Conversation

```sh
akb task chat WC-12
akb task chat 12 --limit 5
akb task chat 12 --all
akb task chat 12 --follow
akb task chat 12 --stop
akb task chat 12 "Revise the draft"
akb task resume 12 --runtime Carbon
```

A read prints `Task execution` and `Chat reply` separately, followed by the latest 20
messages, oldest first. Messages show time and author, with stopped markers and image names
where available. Use `--limit <n>` with a positive integer or `--all` to change the history window.
Reading a failed reply exits 0 and shows the failure reason.

`--follow` prints history, then progress and the final result of the reply active at entry.
The original job supplies its final outcome even if another reply starts. The log connection
resumes after the last event it delivered. A completed or stopped reply exits 0. Failed,
conflicting or offline replies and unrecoverable log loss exit nonzero with a diagnostic.
Ctrl+C exits 130 and closes the local connection while the server reply continues.

`--stop` targets the reply active at entry. It reports whether the stop was requested,
confirmed, unnecessary, or the target ended or was replaced. Use `akb task stop` to stop
task execution. Pass a message, `--stop`, or history and follow options as separate calls.

## Report a synchronization failure

```text
akb task fail <task> <reason...> [--board <dir>]
```

Run this from the active Runner synchronization repair session for the bound task.
Exit code 0 confirms the first reason was saved locally. Runner stops the session
and reports the task as failed, retrying the report when Cloud is reachable.
An expired session, a task or board mismatch, or a local write error returns a
nonzero exit code with an English diagnostic.
