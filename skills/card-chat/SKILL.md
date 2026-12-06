---
name: card-chat
description: Use when the user asks about, discusses, or acts on an existing WildCrane task card.
---

In a WildCrane card chat, use the supplied task context.

In an independent chat, call `wildcrane_status` once per chat with `path` set to the current working directory, only for its `akb` path. Find the task with `akb task list` if needed, then run `akb task context <task> --action card-chat` and follow it, using that path in place of `akb`.
