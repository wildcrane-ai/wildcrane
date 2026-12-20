# Rate-Limited Cookie Acquisition

Read and use this workflow only after public access has failed and the user has explicitly accepted the account-ban risk and authorized a cookie source (ideally from a secondary/throwaway account).

- **Minimal scope**: download only explicit single-item URLs (one video, audio, or post at a time). Never run authenticated requests against profiles, feeds, playlists, channels, saved lists, or full-account exports, and never batch-crawl.
- **Mandatory rate limiting**: keep concurrency at one and add randomized delays on every run, accepting slower execution:
  - **Video / Reel**:
    ```bash
    yt-dlp --no-playlist --concurrent-fragments 1 --sleep-requests 2 --sleep-interval 5 --max-sleep-interval 10 \
      --cookies "<path>" --merge-output-format mp4 -o "<dir>/reference.%(ext)s" "<url>"
    ```
  - **Image / carousel**:
    ```bash
    gallery-dl --sleep-request 2-5 --sleep 5-10 \
      --cookies "<path>" -D "<dir>/reference" -f "{num:>02}_{filename}.{extension}" "<url>"
    ```
    Omit `-f` and its template for non-Instagram sites. Replace `--cookies "<path>"` with `--cookies-from-browser "<browser>"` only when the user authorizes a specific browser profile (prefer a dedicated secondary-account profile or exported cookies file).
- **Stop on any risk signal**: if a run returns HTTP 429, a captcha/challenge, a checkpoint, or an auth failure, stop immediately—never retry, raise concurrency, or probe other browsers. Ask the user for a local file instead.
- **Credential hygiene**: never store raw cookie contents, tokens, or credentials in Studio config, cards, or logs, and do not save cookie acquisition as a silent default for future runs.
