---
name: card-chat
description: Use when the user asks about, discusses, or acts on an existing WildCrane task card and <guide name="card-chat"> is absent.
---

If `<guide name="card-chat">` for the requested card is already in this session, use it and skip loading.

Otherwise, call `wildcrane_status` once per chat with `path` set to the current working directory only for its `akb` path, find the task with `akb task list` if needed, then run `akb task context <task> --action card-chat` once with that path in place of `akb` and follow its output.
