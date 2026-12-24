---
name: social-publish
description: Package social media deliverables into channel-ready publishing packs and offer safe, user-controlled publishing options via interactive questions during Review, with manual publishing recommended by default.
---

# Social Publish Handoff

Prepare a channel-ready publishing pack during Review and let the user choose how to publish via an explicit interactive question before approval. Never auto-publish or raise surprise questions mid-Delivery when a choice is already settled.

## 1. Prepare `publish-pack.md` (Review)

Write `publish-pack.md` alongside the `carousel` Preview (and copy it next to the ordered `01-...`, `02-...` media files at Delivery):

- **Media checklist**: exact ordered filenames, aspect ratio, and PNG/MP4 type per slide.
- **Channel copy**: ready-to-copy fields matching the target channel ref (Instagram caption + 3–5 hashtags + alt text; Xiaohongshu <= 20-char title + body + tags; TikTok caption + audio note; LinkedIn post text).
- **Native app reminders**: mobile-only touches the user may add when posting (such as Instagram Shop product tags, trending TikTok audio, or scheduling).

## 2. Ask Publishing Choice via Questions (Review, before approval)

If the user has not already specified export-only or a publishing method, ask once during Review using `akb task update-questions` (`$WILDCRANE_GUIDES_DIR/update-questions.md`). Always list **Manual publish** first as `--recommended-option`:

- **Manual publish (`--recommended-option`)**: deliver the exported media files and `publish-pack.md` for direct posting on phone or desktop—zero account risk and full access to native shop tags and audio.
- **Browser-assisted draft fill (`--option`)**: use the user's logged-in local browser (such as ego-browser) to upload ordered media and fill text fields, stopping at Save Draft or the pre-publish screen for manual review and click. State plainly that browser automation carries platform anti-automation risk and must not mix isolated multi-store accounts in one browser profile.
- **Official API / scheduler (`--option`, conditional)**: include only when a configured local integration (for example Instagram Graph API, LinkedIn API, Buffer, Metricool, or Later) is already detected on the Runner; never fabricate unconfigured integrations.

## 3. Execute Confirmed Choice (Delivery)

- **Manual publish (default or selected)**: confirm the delivered folder path, ordered media files, and `publish-pack.md`, then finish Delivery cleanly.
- **Browser-assisted draft fill**:
  - Confirm the user is signed into the exact target account in a dedicated browser profile.
  - Upload media in exact slide order and populate text fields only.
  - **Always stop before Publish**: save as draft or pause on the final review screen so the user inspects crops, adds native shop tags or audio, handles any verification prompt, and clicks Publish manually.
  - Never bypass CAPTCHAs, login walls, or 2FA/anti-bot checks; pause immediately if one appears.
- **Official API / scheduler**: submit as a draft or scheduled post for the confirmed time (never publish live silently) and record the returned draft or post ID/link.
