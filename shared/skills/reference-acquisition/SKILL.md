---
name: reference-acquisition
description: Download reference videos, images, carousels, and post text from a link or delegated source into the task's Asset folder. Skip when usable files are already provided.
---

Save downloaded files into the task's Asset folder (`<dir>`).

- **Latest extractor**: when `uvx` is available, prefer `uvx -q yt-dlp@latest` and `uvx -q gallery-dl@latest` over global installs. If a local install fails with a non-auth, non-rate-limit error, retry once with `@latest`.
- **Video / Reel** (add `--write-description` if post text is needed):
  ```bash
  yt-dlp --merge-output-format mp4 -o "<dir>/reference.%(ext)s" "<url>"
  ```
- **Instagram image / carousel** (numbered in post order; add `--write-info-json` for the caption in `info.json`):
  ```bash
  gallery-dl -D "<dir>/reference" -f "{num:>02}_{filename}.{extension}" "<url>"
  ```
  For other image sites, omit `-f` and its template.
- **Profile / account URL**: when given only a social profile URL, fetch recent metadata first (`gallery-dl --range 1-40 -j "<url>"`), pick 1–3 matching posts, and download each post URL individually.
- **Direct media URL**:
  ```bash
  curl -fL -o "<dir>/<file>" "<url>"
  ```
- **Login / saved preference**: if Studio config specifies a browser (`--cookies-from-browser <browser>`) or local cookies file (`--cookies <path>`) for the site, apply it on the first run. Never store raw cookies or credentials in config or cards.
- **Fail fast**: if a user-supplied link fails with a login, anti-bot, or browser-permission error, stop after that attempt—do not retry platform pages with `curl` or probe other browsers. Report the error in plain language and ask the user for a local file, an alternate direct link, or an authorized login/cookie path. When asked to pick a reference, try another downloadable source instead.
