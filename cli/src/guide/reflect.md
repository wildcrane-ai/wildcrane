# Reflect on completed cards

Read each `<card>` and its `shipped` content. Use `$WILDCRANE_GUIDES_DIR/follow-up-decision.md` to evaluate only follow-ups surfaced by each card and check coverage across the batch. Complete the judgment in this run. When nothing qualifies, propose nothing at all. Most batches end there.

- **Existing card**: if shipped work invalidates an open task's plan, run `akb task revise <id> "<the change and why>"` instead.
- **Worth doing**: write each proposal in the **Goal format** of `$WILDCRANE_GUIDES_DIR/discuss-goal.md`, using the source card's `studio:` and stating the evidence. Put the title on the first line of the request and end the body with the archived card path.

```text
akb task create --source "#<card-number>" --slug <short-english-slug> "<title and request>"
```

Create one task per proposal, using its archived source card's number. Submit nothing for `skip`.
