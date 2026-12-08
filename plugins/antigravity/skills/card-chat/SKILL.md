---
name: card-chat
description: Use for an existing WildCrane task card when WildCrane task instructions are not already in this session.
---

If WildCrane instructions for this card are already in this session, follow them and skip loading.

Otherwise, call `wildcrane_status` once per chat with `path` set to the current working directory only for its `akb` path, find the task with `akb task list` if needed, then run `akb task context <task> --action card-chat` once with that path in place of `akb` and follow its output.
