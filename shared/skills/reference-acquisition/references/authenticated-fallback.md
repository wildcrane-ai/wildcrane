# Authenticated Fallback Acquisition

Read and use this workflow only after public access has failed and the user still needs that blocked link.

## Shared Guardrails

- **Consent & risk warning**: before running either method, warn the user about account throttling, verification, or suspension (especially on a primary account), recommend a secondary/throwaway account or dedicated browser profile, and proceed only after explicit consent.
- **Single-item scope**: fetch only one explicit post, video, or audio URL at a time. Never browse or crawl profiles, feeds, playlists, channels, saved lists, or full accounts.
- **Stop & hand off**: on any login confirmation, captcha, security checkpoint, HTTP 429, or auth failure, stop immediately—never retry, raise concurrency, or bypass it—and hand off to the user via `$WILDCRANE_GUIDES_DIR/update-questions.md` (to complete the check or supply local files).
- **Credential hygiene**: never store raw cookies, tokens, or credentials in Studio config, cards, or logs, and never save authenticated fetching as a silent default.

## Browser Automation (Single Image, Carousel, or Text Post)

Offer before cookies for blocked image, carousel, or text posts; do not use this path to scrape videos or Reels.

- **Single-post capture**: use any available browser automation tool in the environment, open only the target post URL, step through a carousel at a normal reading pace, and save the rendered images in post order (`<dir>/reference/01_...`) plus any needed caption or text.

## Rate-Limited Cookies (Video/Audio, or When Browser Automation Is Unavailable or Declined)

Note that strict rate limiting is slow and single-link only, and require an explicit user-provided cookie source.

- **Mandatory rate limiting**: keep concurrency at one with randomized delays on every run:
  - **Video / Audio** (omit `--merge-output-format mp4` for audio-only episodes):
    ```bash
    yt-dlp --no-playlist --concurrent-fragments 1 --sleep-requests 2 --sleep-interval 5 --max-sleep-interval 10 \
      --cookies "<path>" --merge-output-format mp4 -o "<dir>/reference.%(ext)s" "<url>"
    ```
  - **Image / carousel**:
    ```bash
    gallery-dl --sleep-request 2-5 --sleep 5-10 \
      --cookies "<path>" -D "<dir>/reference" -f "{num:>02}_{filename}.{extension}" "<url>"
    ```
    Omit `-f` and its template for non-Instagram sites. Replace `--cookies "<path>"` with `--cookies-from-browser "<browser>"` only for a user-authorized browser profile.
