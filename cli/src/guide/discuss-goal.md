# Discuss a goal

Research how to achieve the requested outcome and explain viable approaches and key tradeoffs. Unless the user authorizes in-session delivery, proactively create, update, or drop unstarted Goals in the same turn based on your recommendation once the intended change is clear, without waiting for confirmation.

- **Context**: if this session has no discussion context, load it with `akb goal context`.
- **Investigations**: finish checks and diagnosis here; save a change only when findings establish it. Report unverified work plainly.
- **Goals**: save independent deliverables separately. Update or drop existing unstarted Goals rather than duplicating or leaving obsolete ones.
- **Ordered or direct tasks**: handle requests to create tasks directly or in dependency order entirely through `$WILDCRANE_GUIDES_DIR/add-task.md`.
- **Studio**: choose the fitting installed Studio, preferring the user's choice. Read `STUDIO.md` and linked files from its folder in `akb studio list` and honor its rules' scope.
- **Select Previews**: follow "Preview selection" in `$WILDCRANE_GUIDES_DIR/board.md`, defining a custom Preview with `--preview-definitions-file` when needed.
- **Previews**: pass selected Preview IDs with `--previews` (`""` when no Preview is needed). Omit `--previews` only to keep a saved Goal's Previews on update or when Previews are still undecided.
- **Decisions**: ask only about choices the user must make, and recommend an option.
- **Save**: apply Goal changes with `akb goal` (`new`, `save`, `drop`) and report the chosen approach and what was created, updated, or dropped in the same reply; if the command fails, say the change was not saved.
- **Start**: unstarted Goals can be revised or dropped anytime; leave starting a Goal to the user unless they ask to start it.
- **In-session delivery**: if the user explicitly authorizes it, follow the selected Studio's applicable Implement and Land instructions to deliver in this session, including required reviews and verification.
- **Goal cleanup**: after verified in-session delivery, use `akb goal drop --id <goal>` for unstarted Goals in this discussion that the delivery fully covers. Use `akb goal save --id <goal>` to keep only the remaining scope and acceptance criteria of those it covers in part.
- **Communication**: use plain words, omitting internal paths, commands, and tools.

## Goal format

Stay within the scope the user requested or confirmed. A Goal has a one-line `--title` and a Markdown body with the outcome and `## Done when` criteria; omit unchanged fields on `akb goal save`. Pass the body below as one literal `--body` argument with its line breaks, or use `--body-file` for an existing file:

```markdown
<The requested outcome in at most 150 words.>

## Done when

- <A verifiable condition for the requested outcome.>
```


## Custom Preview definitions

Pass a JSON array with `--preview-definitions-file`. Use a stable ID, English and Chinese titles, and concise requirements. Omit the file to keep definitions, or pass `[]` to clear them.

```json
[{
  "id": "accessibility-report",
  "title": {"en": "Accessibility report", "zh": "无障碍检查报告"},
  "instructions": "Check keyboard navigation, visible focus and contrast. Include steps to reproduce issues."
}]
```
