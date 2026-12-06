---
name: reference-acquisition
description: Download reference videos, images, carousels, and post text from a link or delegated source into the task's Asset folder. Skip when usable files are already provided.
---

Save downloaded files into the task's Asset folder (`<dir>`).

- **Video / Reel** (add `--write-description` if post text is needed):
  ```bash
  yt-dlp --merge-output-format mp4 -o "<dir>/reference.%(ext)s" "<url>"
  ```
- **Instagram image / carousel** (numbered in post order; add `--write-info-json` for the caption in `info.json`):
  ```bash
  gallery-dl -D "<dir>/reference" -f "{num:>02}_{filename}.{extension}" "<url>"
  ```
  For other image sites, omit `-f` and its template.
- **Direct media URL**:
  ```bash
  curl -fL -o "<dir>/<file>" "<url>"
  ```
- **Login required**: Retry with `--cookies-from-browser chrome` (or another signed-in browser).
- **Fallback**: When asked to pick a reference, try another downloadable source if blocked. If a user-supplied link still fails, report the error and ask for the file or another link.
