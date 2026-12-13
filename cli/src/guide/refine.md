# Refine a card

Refine the requirements and prepare all selected Previews. Skip further refinement when both are ready for review.

- **Check viability**: check agent-proposed cards on the creation scaffold against the project. For obsolete or completed cards, stop before preparing Previews. Remove unchecked proposals with `akb task remove <id> "<evidence>"` and ask whether to discard other cards.
- **Groups**: preserve subtask coverage and progress, fill gaps without duplication, and leave the parent open while subtasks remain.
- **Review**: use the supplied Review or read `akb task review <id>` for missing details. If undecided, follow the Studio and "Preview selection" in `$WILDCRANE_GUIDES_DIR/board.md` and save `--previews <ids>` (`""` for none).
- **Previews**: follow the Studio's rules and prepare every selected `<Preview id="...">` for review, including finished outputs such as videos and articles. Use `$WILDCRANE_GUIDES_DIR/update-questions.md` for required prerequisite confirmations and prepare each dependent Preview in the turn that confirms its prerequisite.
- **Delivery**: follow the Studio's delivery flow for approved implementation, checks, and landing. Reserve project code changes for Coding delivery.
- **Decisions**: check relevant decisions in `docs/kanban/memory/agents/planner/planning.md` and follow project evidence and conventions. Ask before changing scope, following `$WILDCRANE_GUIDES_DIR/update-questions.md`.
- **Verification**: confirm prerequisites and plan representative checks for the outcome, project rules, and material risks. Keep optional checks optional.
- **Card**: rewrite references to cards no longer on the board. Save the card and Previews under `$WILDCRANE_GUIDES_DIR/writing.md`. Before finishing, run `akb task validate <task>` and fix every error.
