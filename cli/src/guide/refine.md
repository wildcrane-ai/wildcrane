# Refine a card

Refine only what is needed to make the requested outcome buildable. Skip further refinement when it is ready to build.

- **Unchecked cards**: check unrefined agent-proposed cards (still on the creation scaffold) against the project, rejecting obsolete or completed work with `akb task remove <id> "<evidence>"` and stopping.
- **Other obsolete or completed cards**: ask whether to discard, run no previews, and stop.
- **Groups**: preserve subtask coverage and progress, fill gaps without duplication, and leave the parent open while subtasks remain.
- **Verification**: plan representative checks for the outcome, project rules and material risks, confirm prerequisites, and keep optional coverage optional.
- **Review**: use the supplied Review and read `akb task review <id>` if details are missing. If undecided, evaluate needed Previews against the Studio's rules and “Preview selection” in `$WILDCRANE_GUIDES_DIR/board.md`, then save `--previews <ids>` (`""` when none is needed).
- **Previews**: follow the Studio's Preview rules (including agent-proposed tasks) and prepare every selected `<Preview id="...">` block directly for review. When a later Preview depends on confirming an earlier one, follow `$WILDCRANE_GUIDES_DIR/update-questions.md` and wait for the answer before preparing the dependent Preview.
- **Delivery**: the Studio's delivery flow handles separate implementation and its checks.
- **References**: rewrite mentions of cards no longer on the board.
- **Decisions**: check relevant decisions in `docs/kanban/memory/agents/planner/planning.md` and use project evidence and conventions; ask before changing scope and only as `$WILDCRANE_GUIDES_DIR/update-questions.md` allows.
- **Card**: save the refined card and selected Previews, follow the Studio rules and `$WILDCRANE_GUIDES_DIR/writing.md`, and fix every error from `akb task validate <id>`.

Follow the printed closing steps. Wait only for required approvals; completion still requires Studio delivery checks.
