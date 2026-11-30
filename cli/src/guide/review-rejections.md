# Learn from tasks the user removed

Read the removed tasks listed for you and keep what their reasons say about what the user
lastingly does not want in `rejected.md` files. Writing nothing is a complete result; most
reasons say nothing lasting.

The flow lists new task rejections (each card's file in `.archive/`), each with the reason the user gave.

- **Only what the user stated**: read the task and its reason together. Keep a note only
  where the reason states a lasting preference or constraint that would decide future tasks
  — "we don't serve enterprise SSO requests", not "duplicate" or "not now". Never infer one.
- **Where it goes**: `docs/kanban/memory/agents/planner/<module>/rejected.md` for the module in
  `docs/kanban/modules.md` the preference is about, or
  `docs/kanban/memory/agents/planner/rejected.md` when it spans modules; create it if missing.
  Never invent a module.
- **One line each**: `- **<what not to do>**: <why, in the user's terms> (#<id>, ...)`; always keep sources.
- **Merge, don't repeat**: fold an equivalent preference into the existing line and add the new source.
- **The later word stands**: where a new reason contradicts a line, rewrite that line to the
  new position and cite both.
- **Respect the user's edits**: a line with no source was written by the user; leave it.
- **Change nothing else**: no card, no other memory file; ask no questions.
- **Report**: each task read and the line it added or changed, or that it earned none.
