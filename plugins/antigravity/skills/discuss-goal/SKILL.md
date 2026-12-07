---
name: discuss-goal
description: Use to discuss new work and prepare a WildCrane goal when <guide name="discuss-goal"> is absent.
---

If `<guide name="discuss-goal">` is already in this session, use it and skip loading.

Otherwise, call `wildcrane_draft_read` with the current directory as `path`, pass the returned `discussion` as `discussionId` on later reads, and run `akb goal context` once with the returned `akb` path and `WILDCRANE_DISCUSSION=<the returned discussion>` and follow its output.
