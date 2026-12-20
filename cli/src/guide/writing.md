# Write a card

A card has a **human half** for review and a folded **agent half** for implementation.
Use this order, keep the English section titles, and keep the required agent sections (`Todo`, `Decided by the agent`):

```text
<Optional short paragraph: only when delivery needs context beyond Previews, or no Previews exist.>

## Worth noting              <- optional; user's answers and material decisions delivery still needs; omit when empty
- **<decision>**: <chosen behavior and main cost in one sentence>

## Worth noting after implementation
- **<decision>**: <chosen behavior and main cost in one sentence>
                             <- settled by the build; omit when empty; no logs or open questions

<Preview id="<id>">         <- requested deliverable
<result Markdown and assets>
</Preview>

<!-- agent -->               <- folded content starts here

## Done when                 <- acceptance checklist, when supplied; omit when empty
- [ ] <observable result>

## Todo                      <- short build actions; finish planning before writing steps
- [ ] <short action>

## Decided by the agent      <- non-obvious assumptions only; empty by default
- **<decision>**: <answer and required action>
### Overruled by the user    <- superseded decisions, always last
```

- **Card notes**: keep the opening paragraph and `## Worth noting` only when they give delivery
  (or review of non-Previewed scope) context that Previews do not already show—such as translating
  a UI mockup into production code, non-Previewed changes, or cards without Previews. Omit both
  once Previews carry the full deliverable and delivery only exports, saves, publishes, or applies
  the shown diff; keep paths and execution details below `<!-- agent -->`.
- **Decisions**: add an entry to `## Worth noting` only when it passes the material-decision test
  in `$WILDCRANE_GUIDES_DIR/update-questions.md` and adds context not already visible in Previews;
  merge entries governed by one policy and keep only the decision and its main cost.
- **Delivery boundary**: Worth noting after implementation never changes approved scope or
  blocks an ongoing delivery; the build must fix deviations or refer them to the user.
- **Preview sections**: use matching Preview tags and a stable Studio ID; keep the ID when revising.
  Update only the requested Preview outputs. Keep unrelated outputs intact.
  The app supplies localized titles and icons. Group files of one deliverable with Set.
- **Previews**: follow "Task context" in `$WILDCRANE_GUIDES_DIR/board.md` before preparing or revising a Preview.
- **Preview presentation**: before submitting a Preview, check that it shows the deliverable directly
  and includes only brief surrounding text needed for review or requested by the user, stated once.
- **Preserve work**: leave checked todos and supplied Done when checklists unchanged; append a
  todo to reverse completed work, and move user-overruled decisions to Overruled by the user
  until the card leaves no room to repeat them.
- **Writing**: write clear behavior and necessary tradeoffs for a fresh reader, and state each fact once.
- **Agent half**: follow this guide, not long past cards. Keep `Done when` only for supplied
  acceptance checklists, `Todo` to short actions without restating the body or Previews, and
  `Decided by the agent` empty except for non-obvious assumptions that prevent mistakes; omit
  process logs.
- **Frontmatter**: never edit frontmatter by hand; use `akb task update` or `akb task update-questions`.
- **Validate**: run `akb task validate <id>` after edits and fix every reported file and line.
