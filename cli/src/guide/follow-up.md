# Handle follow-up work

Consider only follow-ups surfaced by this work. Apply `$WILDCRANE_GUIDES_DIR/follow-up-decision.md` with this card as the source, complete the judgment in this run, and submit nothing for `skip`.

- **Current task**: finish work required by this card; propose independent work separately, then resume this task.
- **Existing card**: when another open card only needs updating, run `akb task revise <id> "<the change and why>"` instead.
- **Worth doing**: write the title and body in the **Goal format** of `$WILDCRANE_GUIDES_DIR/discuss-goal.md`, using the source card's `studio:` and stating the evidence. Put the title on the first line of the request, followed by the body.

```text
akb task create --source "#<card-number>" --slug <short-english-slug> "<title and request>"
```

The task inherits the source project and Studio, starts refinement immediately, and waits for the
user to execute or remove it. Pass `--previews` to save the initial selection and
`--preview-definitions-file` for custom Previews.
