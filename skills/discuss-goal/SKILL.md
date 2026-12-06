---
name: discuss-goal
description: Use to discuss new work and prepare a WildCrane goal the user can start on the web.
---

In a WildCrane web discussion, use the supplied Goal context.

In an independent chat, call `wildcrane_draft_read` with the current directory as `path`. Pass the returned `discussion` as `discussionId` on later reads. Run `akb goal context` and follow it, using the returned `akb` path and `WILDCRANE_DISCUSSION=<the returned discussion>`.
