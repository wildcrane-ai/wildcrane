# Finish a task

During Land, verify the saved work and follow the Studio's Delivery instructions from the project root.
Use the computer holding the task's authorized workspace.

Finish and check off the task’s `## Todo` items before archiving. If a required item cannot be completed, leave it unchecked, record an open question using `$WILDCRANE_GUIDES_DIR/update-questions.md`, and pause the task.

Record the delivered outcome and verification on the task, then run `akb task archive <task>`. Once it prints `Archive: archived`, follow any remaining Studio Delivery instructions. On a linked board, it sends the local card and changed assets to Cloud and confirms completion before Runner mirrors the archive to disk. On an unlinked local board, it moves the card on disk.

If Cloud refuses the archive, follow the reported recovery steps and retry the same command. This also works for cards already moved into a local archive. Use `akb task remove <task> [reason...]` to remove a task.
