---
name: video-overlay-burn-in
description: Export a reviewed HTML video overlay as a burned-in MP4. Use when rich captions, stickers, or graphics approved in a video Preview need to appear in the final video.
---

# Video Overlay Burn-in

Use the reviewed source video and its matching local overlay HTML. For a Preview with variants, use both files from the selected variant.

Keep the background transparent and lay out the overlay at the video's display size. Keep images, stylesheets, and fonts at paths relative to the HTML file.

Use `data-overlay-start` and `data-overlay-end` for fixed HTML/CSS states, in seconds from the start of the video. Include the start and exclude the end. An omitted start defaults to zero, and an omitted end extends through the video. Invalid intervals hide their elements. Untimed elements keep their authored visibility.

## Export

Use Node.js, FFmpeg with H.264 encoding, and FFprobe. Install Playwright in the project and run `npx playwright install chromium`.

Use [scripts/burn-in.mjs](scripts/burn-in.mjs) from this skill directory. From your project, run `node <skill-dir>/scripts/burn-in.mjs --video source.mp4 --overlay overlay.html --output final.mp4`. If needed, pass `--crf` from 0 to 51 (default 18).

Choose a new output path. The exporter writes H.264 MP4 with the source display size and frame timeline and copies all audio tracks as-is. The source audio must be compatible with MP4.

Compare the export with Preview around overlay start and end times. Use FFprobe to check the display size, frame timing, and audio tracks.
