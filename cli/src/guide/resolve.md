# Resolve questions

Apply the answers the user supplied to existing open questions. Leave every unanswered
question unchanged. While applying answers, do not research, choose for the user, raise
another question, or change the implementation.

## Apply each answer

1. Match each supplied answer to its open question. Leave unanswered questions unchanged.
   If a submitted answer needs clarification, use `--update` on that question to ask for
   the missing detail and return it to the user's pending questions.
2. Follow `$WILDCRANE_GUIDES_DIR/writing.md`. Merge the answer into the existing decision, keep only the
   selected choice, remove obsolete or contradictory text, preserve completed work, and add
   newly required work as unchecked todos. When the answer changes an agent's section, read
   that agent's rules first, as "Preview ownership" there says.

When an answer accepts a step the user was asked to review and asks for no changes, tick that
step's review todo; an answer asking for changes leaves it unticked.

When an answer chooses to discard the card, first run `akb delivery cancel <delivery>` if a
delivery is in flight, then `akb task remove <id> "<why>" --discard`, and stop. Skip every
remaining step of this guide.

When an answer sends an agent's (`agent:`) section back for rework that the user must confirm
again, keep or `--update` the question instead of dropping it. Once no question is left for
that agent, request each matching agent listed below it whose section is missing or says it
is waiting.

When an answer selects one of several options in a Preview block, remove the rejected
options and their spec-tmp files.

## Record requirement changes for an active delivery

Compare the applied answers with the delivery's approved requirements from
`akb task implement <id> --print`. Record one conclusion per round before closing the questions.

```text
akb delivery answered <delivery> --unchanged "<why>"
akb delivery answered <delivery> --changed "<why>"
```

- **Unchanged**: the answers confirm existing requirements or clarify wording.
- **Changed**: the answers add, remove, or change a requirement, including accepting work
  that differs from the approved requirements. The same delivery resumes with the updated
  requirements and its saved work.

## Curate the human half

Put each answer `$WILDCRANE_GUIDES_DIR/writing.md` places in `Worth noting` in that section; put other
necessary lasting decisions below the boundary.

Re-read the whole human half against the same rule. Remove or move down entries that
fail it, repeat scope, or overlap another entry. Merge entries governed by one decision. One to
three independent items is normal; every additional item needs distinct user-facing stakes.

## Close the answered questions

Save the body and any delivery conclusion first. Drop only the questions whose answers
are fully applied. Runner synchronizes the updated body and question list together.

```text
akb task update-questions <task> --drop <n[,n...]>
```

## Refine

If any question remains open, stop and leave the card waiting. When a delivery is in flight,
continue through implementation after the questions close.

Once no question is left and no delivery is building the card, refine it in this session by
`$WILDCRANE_GUIDES_DIR/refine.md`, which decides readiness:

- **Partial**: when the card was refined before, revisit only what the answers changed.
- **Full**: when the answers reshape the card or it is still on the creation scaffold.
