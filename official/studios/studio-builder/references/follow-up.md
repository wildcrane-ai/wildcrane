# Follow-up Rules

Add a `## Follow-up` section to `STUDIO.md` only when finished tasks should propose follow-up work (in-task follow-ups and post-archive reflection). Omit it to disable both.

- **Contract**: one nonempty `## Follow-up` section enables follow-ups; omit it rather than leaving it blank.
- **Scope**: state only this Studio's domain-specific admission rules. Do not repeat generic evidence, board-coverage, or user-decision checks from `$WILDCRANE_GUIDES_DIR/follow-up-decision.md`.
- **Context**: `## Follow-up` is read on demand from the Studio's current version and is omitted from normal task and planning context.
- **Format**: place `## Follow-up` after `## Delivery` (before `## Previews`, if any) using `Allow:` and `Avoid:` bullet lists.

```markdown
## Follow-up

Allow:
- <domain work worth proposing when evidenced by finished tasks>
- <another qualifying category>

Avoid:
- <work in this domain reserved for the user>
- <out-of-scope or low-value follow-ups for this Studio>
```
