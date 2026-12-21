---
name: reference-acquisition
description: Download reference videos, images, carousels, and post text from a link or delegated source into the task's Asset folder. Skip when usable files are already provided.
---

Save downloaded files into the task's Asset folder (`<dir>`). Default to public, unauthenticated access to protect the user's account from suspension.

- **Setup**: use `yt-dlp`, `gallery-dl`, and `curl` for public downloads; optional browser automation uses any available environment tool (such as `ego-browser` or Playwright).

- **Latest extractor**: when `uvx` is available, prefer `uvx -q yt-dlp@latest` and `uvx -q gallery-dl@latest` over global installs. If a local install fails with a non-auth, non-rate-limit error, retry once with `@latest`.
- **Video / Reel** (add `--write-description` if post text is needed):
  ```bash
  yt-dlp --no-playlist --merge-output-format mp4 -o "<dir>/reference.%(ext)s" "<url>"
  ```
- **Instagram image / carousel** (numbered in post order; add `--write-info-json` for the caption in `info.json`):
  ```bash
  gallery-dl -D "<dir>/reference" -f "{num:>02}_{filename}.{extension}" "<url>"
  ```
  For other image sites, omit `-f` and its template.
- **Profile / account URL**: prefer individual post URLs. When given only a public profile URL, inspect at most a few recent posts (`gallery-dl --range 1-5 --sleep-request 2-5 -j "<url>"`), pick 1–3 matching posts, and download each post URL individually; never bulk-export an account.
- **Direct media URL**:
  ```bash
  curl -fL -o "<dir>/<file>" "<url>"
  ```
- **Fail fast**: if a link fails with a login, anti-bot, or permission error, stop after that attempt—never retry platform pages with `curl`, launch or probe browsers, or use cookies automatically. When asked to pick a reference, switch to another public source; otherwise explain the block and ask first for a local file or public direct link.
- **Authenticated fallback**: only when the user still needs that blocked link, read [authenticated fallback](references/authenticated-fallback.md) before offering or running browser automation or rate-limited cookies.
