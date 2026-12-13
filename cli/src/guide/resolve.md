# Resolve questions

- **Apply answers**: match supplied answers to open questions. Finish recording those answers before doing research, raising new questions, or changing implementation. For an answer that needs clarification, use `--update` to return the question to the user. Update the card under `$WILDCRANE_GUIDES_DIR/writing.md` and add newly required todos.
- **Discard**: if the user chooses to remove the task, end any active local build with `akb task cancel-build <task>`, then run `akb task remove <task> "<why>" --discard` and stop.
- **Close**: save the card. Use `akb task update-questions <task> --drop <n[,n...]>` to drop only questions whose answers you fully applied. Run `akb task validate <task>` and fix every error.
- **Continue**: if questions remain open, leave the card waiting. Otherwise continue the task in its saved workspace or follow `$WILDCRANE_GUIDES_DIR/refine.md` in this turn to prepare the remaining selected Previews. Revisit only affected planning unless the card is still on the creation scaffold.
