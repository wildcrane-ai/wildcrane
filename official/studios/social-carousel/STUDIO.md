---
name: Social Carousel
names:
  zh: 社媒图文
description:
  en: Create multi-slide social carousels for Instagram, Xiaohongshu, TikTok, and LinkedIn with reusable Style Skills, first-post brand calibration, live TSX/HTML previews, and channel publishing packs.
  zh: 用可复用风格 Skill 创作 Instagram、小红书、TikTok、LinkedIn 多渠道社媒图文，支持首篇品牌化校准、实时 TSX/HTML 预览、自动化排版体检与渠道发布包交付。
needsArtifact: true
category: writing
previews:
  brand-style:
    title:
      en: Style & brand
      zh: 风格与品牌
    description:
      en: Preview a newly chosen Style Skill adapted to your brand on this post's real slides before finalizing.
      zh: 首次选用新风格或做品牌校准时，直接用本篇真实内容实时预览效果，确认后再定稿。
  carousel:
    title:
      en: Carousel
      zh: 成品图文
    description:
      en: Review the complete carousel slides as live TSX/HTML (or exported PNG/MP4) and the channel publishing pack.
      zh: 审阅完整多页图文（审阅期实时预览 TSX/HTML 页面源，交付时导出 PNG/MP4）及对应渠道发布文案包。
featuredPreviews:
  - brand-style
  - carousel
---

## Setup

- **Style Skills**: fetch catalog styles via `akb template` (`carousel-style`) fresh per task or load a local `SKILL.md`; keep motion enabled when supported.
- **Media**: prefer user-supplied product photos, screenshots, or clips; call `akb tool image` (with `--ref` for visual consistency) only when generated visuals are needed and Cloud credits are available.
- **Audit & export**: review-stage layout checks use [export-slides.mjs](scripts/export-slides.mjs) (Node.js + local Chromium); final export uses the style's script, `akb tool capture`, or `export-slides.mjs --mode export --video` (FFmpeg required for MP4).

## Planning

- **Context order**: resolve preferences in order—**current task > Preview Memory > project `brand-profile.md` (or workspace Studio config) > `recent-posts.md`**.
- **First post or style switch**: gather missing brand inputs (website or palette, logo, product photos, voice/banned words, target channel), search `carousel-style` if needed, select `--previews brand-style,carousel`, and confirm `brand-style` via `--mode confirm` (`$WILDCRANE_GUIDES_DIR/update-questions.md`) before finalizing `carousel`.
- **Repeat posts & edits**: select `--previews carousel` only once the brand baseline and Style Skill are locked.
- **Multi-channel & series**: split cross-channel adaptations (e.g., Instagram EN `4:5` + Xiaohongshu ZH `3:4`) or series into a Group Task (pilot first, remaining subtasks parallel via `blocked_by`); keep cards thin once Previews carry the deliverable, placing paths and notes below `<!-- agent -->`.

## Workflow

- **Channel & media refs**: read only the applicable short guides in `references/channels/` ([instagram](references/channels/instagram.md), [xiaohongshu](references/channels/xiaohongshu.md), [tiktok-photo](references/channels/tiktok-photo.md), [linkedin](references/channels/linkedin.md)) and `references/media/` ([ecommerce-product](references/media/ecommerce-product.md), [motion-carousel](references/media/motion-carousel.md)).
- **Copy fidelity**: preserve supplied complete copy verbatim (paginate and wrap only) unless rewriting or titles are explicitly requested; never invent filler copy or unrequested structural chrome to fill template slots.
- **Build & audit**: follow [carousel workflow](references/workflow.md) to load the Style Skill, calibrate brand tokens in decoupled slide sources, run `--mode check` before a single `akb task validate`, and delegate visual PNG checks to an isolated lightweight subagent only on first full drafts, style switches, or major redesigns.
- **Publishing choice during review**: prepare `publish-pack.md` and follow [social-publish](skills/social-publish/SKILL.md) to ask for the publishing method via `akb task update-questions` (recommending manual publish first) before approval—skip when the user already requested export-only or specified a method.

## Delivery

- **Export & land**: export final media per [carousel workflow](references/workflow.md#5-final-export-at-delivery) (animated: **MP4 + PNG**; static: **PNG**), deliver ordered media, editable slide sources, and `publish-pack.md` to the requested path or project subdirectory, verify slide order and playback, and record paths.
- **Persist baseline & ledger**: write newly approved brand calibration to project `brand-profile.md` and prepend a one-line entry to `recent-posts.md` (rolling cap of 20; never copy upstream templates into the project).
- **Publishing handoff**: execute the confirmed publishing option per [social-publish](skills/social-publish/SKILL.md) (defaulting to manual publish pack delivery; never auto-publish).

## Previews

### brand-style

Show the post's real slides adapted to the brand as live `.tsx`/`.html` in `<Storyboard src="asset:carousel/style-storyboard.yaml" label="Style & brand" />`—never use placeholder text or attach raw code/SKILL files. Check style fit, brand palette/font/logo integration, copy fidelity, and animation pacing.

### carousel

Show live `.tsx`/`.html` slides in `<Storyboard src="asset:carousel/storyboard.yaml" label="Carousel" />` during review (switch to exported MP4 `loop: true` + PNG only when requested or at delivery), plus `<Asset src="asset:carousel/publish-pack.md" label="Publishing pack" />` when channel copy is part of the deliverable. Use `<Compare>` only when comparing cover candidates on request. Check copy fidelity, typography legibility, product/factual accuracy, and channel fit.

Read relevant files on demand from `previews/social-carousel/carousel/{project,workspace}/`. If saved memory conflicts with the user's current request or task facts, follow the current request and task facts. Treat `.conflicts/` as unresolved sources. During conversation review, retain only explicitly confirmed lasting feedback in `project/`. Use `workspace/` only when the user explicitly confirms reuse across projects in this workspace.
