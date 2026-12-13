# Decide whether to propose follow-up work

Use these rules for follow-ups and reflection. Read the relevant project files and decisions before deciding.

- **Admission**: use the `Follow-up admission rules` supplied in the source `<card>` block when present. Otherwise run `akb studio list`, open the current folder it lists for the source card's `studio:`, and read `## Follow-up` in `STUDIO.md`. Skip failed lookups, absent or blank rules, and work outside them. Retain the source Studio.
- **Evidence**: verify the requested outcome against current behavior or deliverables; cite evidence and skip resolved work.
- **Agent-proposed bugs**: require evidence of a plausible trigger in real use and an impact worth fixing. Skip minor or self-resolving issues that require combining rare failure windows with extreme edge conditions.
- **Prior decisions**: check `docs/kanban/memory/agents/planner/planning.md` before proposing work. Skip rejected ideas and calls reversed there, in agent redesign notes, or in the source card's `Overruled by the user`.
- **Coverage**: use `akb task list` for the source project and open relevant tasks only. Compare scope and acceptance criteria with open and queued tasks and this batch; skip fully covered outcomes and name what covers them. Partial overlap or a similar title is insufficient.
- **Scope**: use an existing workflow when it meets the need; otherwise retain only the smallest change supported by evidence, without optional interactions or artifacts.
- **User decisions**: leave unresolved product direction, pricing, external commitments, and material trade-offs for the user; ordinary implementation choices belong to the agent.
- **Result**: choose `skip` for work ruled out above, insufficient evidence, or unresolved user decisions; propose work when the full scope is supported and no user decision remains. State the evidence for proposals and submit nothing for `skip`.
