# Resolve board content conflicts

- **Read**: use `akb board conflict list`, then `akb board conflict show <id>` to read the saved three-way versions, current local work and affected content batch. Follow the files' ownership rules. The Runner syncs task asset manifests separately.
- **Decide**: reconcile the intended meaning using the task and relevant decisions; use `$WILDCRANE_GUIDES_DIR/update-questions.md` only for a material choice the evidence cannot settle.
- **Submit**: write a temporary JSON resolution with one `path` and final `content` for each conflicting file, using `null` for deletion, then run `akb board conflict resolve <id> --expect <revision> --file <path>` with the revision just read.
- **Changed facts**: if the command reports changed versions, read the conflict again and reconsider the result; do not refresh away local work or blindly repeat the old resolution.
- **Continue**: after confirmed synchronization, continue from the saved position and preserve completed work.
- **Blocked**: follow upgrade or retired-path instructions before retrying. If resolution or confirmation stays blocked, preserve the content, draft, ID, reason and next check; report the obstacle and honor a user stop.
