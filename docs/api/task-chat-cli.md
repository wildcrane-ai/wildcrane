# Task chat from the CLI

Use the signed-in account and an existing task key, task ID, or number in a linked folder.

## Session context

```text
akb task context <task> --action <action>
akb goal context
```

`task context` prints the guide, card, Review, Studio and applicable configuration as Markdown.
Pass `--action` with one of `card-chat`, `refine`, `revise`, `resolve`, `approve`, `implement`, or
`archive`. The command exits with a usage error if `--action` is omitted.
Use `--board` or `--dir` to choose the board, as with `task show`.
When available, task context includes paths to the chat history and source discussion.

`goal context` prints the discussion guide, any saved Goals in the current host session, and
the path to the discussion history when available.
Both commands prepare read-only local guides and product docs on demand. Task context also
prepares the task’s pinned Studio. The Markdown gives absolute paths for the current context,
including the workspace’s Studio configuration cache when the workspace is known.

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
