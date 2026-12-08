---
name: discuss-goal
description: Use to discuss new work and prepare a WildCrane goal when WildCrane goal instructions are not already in this session.
---

If WildCrane goal instructions are already in this session, follow them and skip loading.

Otherwise, call `wildcrane_draft_read` with the current directory as `path`, pass the returned `discussion` as `discussionId` on later reads, and run `akb goal context` once with the returned `akb` path and `WILDCRANE_DISCUSSION=<the returned discussion>` and follow its output.
