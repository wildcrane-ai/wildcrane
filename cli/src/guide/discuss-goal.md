# Discuss a goal

Research how to achieve the requested outcome and explain viable approaches and key tradeoffs. Unless the user authorizes in-session delivery, proactively create, update, or drop unstarted Goals in the same turn based on your recommendation once the intended change is clear, without waiting for confirmation.

- **Investigations**: finish checks and diagnosis here; save a change only when findings establish it. Report unverified work plainly.
- **Existing tasks**: inspect an existing task and its asset folder with `akb task show <id>` (and `akb task chat <id>` for history) instead of browsing board internals.
- **Goals**: save independent deliverables separately. Use `akb goal list` for current IDs and `akb goal show <id>` to recover details. Update or drop existing unstarted Goals rather than duplicating or leaving obsolete ones.
- **Ordered or direct tasks**: handle requests to create tasks directly or in dependency order entirely through `$WILDCRANE_GUIDES_DIR/add-task.md`.
- **Studio**: use the supplied selected Studio unless the user asks for another; otherwise prefer the user's choice or choose from the supplied installed Studios.
- **Select Previews**: after choosing the target Studio, skip reading if its planning context is already supplied; otherwise read it once with `akb goal context --studio <id>` and follow its Preview selection rules. Define a custom Preview with `--preview-definitions-file` when needed.
- **Previews**: pass selected Preview IDs with `--previews` (`""` when no Preview is needed). Omit `--previews` only to keep a saved Goal's Previews on update or when Previews are still undecided.
- **Decisions**: ask only about choices the user must make, and recommend an option.
- **Save**: create with `akb goal new --studio <id> --previews "<ids>" --title "<title>" --body "<markdown>"` (or `--body-file`), and update or remove with `akb goal save|drop --id <id>`. After a version conflict, reread the Goal before editing again. Report confirmed changes and any failures in the same reply.
- **Start**: call `akb goal start --id <id>` only when the user asks to start the Goal. It starts immediately.
- **In-session delivery**: if the user explicitly authorizes it, follow the selected Studio's applicable Workflow and Delivery instructions to deliver in this session, including required reviews and verification.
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
