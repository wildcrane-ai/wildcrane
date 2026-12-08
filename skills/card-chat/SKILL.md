---
name: card-chat
description: Use for an existing WildCrane task card when WildCrane task instructions are not already in this session.
---

If WildCrane instructions for this card are already in this session, follow them and skip loading. Otherwise, find the task with `akb task list` if needed, then run `akb task context <task> --action card-chat` once and follow its output, using the executable path from the session instructions.
