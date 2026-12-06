# Decide what to ask the user

A decision needs the user's input when project evidence cannot settle it, it materially
affects what the user gets, and it has at least two coherent options.

### The material-decision test

Ask when the tradeoff materially changes the delivered result, the accepted scope, the user's
risk, or a meaningful ongoing cost, and a reasonable reviewer may reject it; a studio's rules
add what else counts. Settle everything else yourself. Leave the question open and stop only
the work that depends on it. An obstacle only the user can clear is a question too: say what
cannot proceed and offer ways forward.

- **Write for users**: each option's outcome and main cost, your recommendation ticked; no
  card ids, agent names, or board jargon.
- **Options**: exclusive unless they genuinely combine (`--mode multi`); never write an
  "other" option, the user always gets one.
- **Not a question**: where a fix goes (`$WILDCRANE_GUIDES_DIR/follow-up.md`).
- **Dependent Preview confirmation**: when a later Preview depends on confirming an earlier one,
  save the prerequisite Preview and ask what to confirm with `--mode confirm`. Wait for the answer
  before preparing the dependent Preview. The task shows one Confirm button; users request revisions
  in chat. Never use a confirmation question just to ask whether to start execution.

```text
akb task update-questions <task> \
  --append "Which behavior should apply?" \
  --recommended-option "A — outcome and cost" \
  --option "B — outcome and cost"

akb task update-questions <task> \
  --append "Confirm the API design and continue to the schema?" \
  --mode confirm
```

Use the current task's key, ID, or project number. Runner saves the current card locally
and synchronizes it with the rest of the card. For a Cloud version conflict, read the card
again and check the question positions before resubmitting.
