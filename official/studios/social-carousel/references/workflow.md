# Carousel Workflow, Brand Profile & Export Reference

## 1. Brand Profile & Post Ledger

### Project brand baseline (`brand-profile.md`)

On the first approved brand calibration (or when brand rules change), write a concise `brand-profile.md` at the project root so future posts reuse locked tokens automatically:

```markdown
# Brand Profile

- **Brand**: <name and one-line positioning>
- **Default channel(s)**: Instagram (`4:5`), Xiaohongshu (`3:4`)
- **Style Skill**: `akb:<name>` or `local:<path>`
- **Palette**: background `#...`, primary ink `#...`, accent `#...`, muted `#...`
- **Typography**: heading `<font>`, body `<font>`
- **Logo**: `<relative path>` (placement and treatment)
- **Voice & banned terms**: <tone in one line; forbidden claims or phrases>
```

### Post ledger (`recent-posts.md`)

At Delivery, prepend one row and keep the latest **20** entries (metadata only, no full post body):

```markdown
# Recent Carousel Posts

| Date | Title | Channel | Style Source | Format | Summary | Path |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-22 | Cold-Brew Concentrate Ritual | Instagram | `akb:kanso-editorial` | 4:5 PNG (6 slides) | Visual hook -> 3 brew ratios -> lifestyle proof -> CTA | `posts/cold-brew-ritual/` |
```

- **`akb:<name>`**: catalog Style Skill fetched fresh per task into a temporary folder (never copied into the project).
- **`local:<path>`**: local custom Style Skill path (for example distilled via Carousel Style Clone).

## 2. Selecting & Loading a Style Skill

Resolve the Style Skill in order:

1. **User-specified**: `akb:<name>`, local directory, or ZIP (extract into a task-isolated temp folder with path-traversal protection).
2. **Saved baseline / ledger**: reuse the locked Style Skill for matching brand or series; if multiple styles apply without a clear choice, list candidates with their typical use cases plus an option to pick a new style.
3. **Catalog search**: run `akb template search --category carousel-style [keywords]`, inspect via `akb template preview <name> --to <tmp>`, and fetch via `akb template get <name> --to <tmp>`.
4. **Benchmark posts**: if the user brings 1–3 benchmark carousels and wants a reusable custom style, suggest distilling a `local:<path>` Skill with Carousel Style Clone first.

Read `<dir>/<name>/SKILL.md` (or `<dir>/SKILL.md`) and its linked references with `references/`, `primitives/`, `scripts/`, `examples/`, and `assets/` intact. Adapt brand colors, typography, logo, and voice inside `_theme.ts` and `_deck.ts` without breaking the style's layout grammar.

## 3. Decoupled Slide Structure

Store task preview files under `carousel/` in the task's Asset folder. Runner compiles `.tsx` + Tailwind directly when all local imports stay inside `slides/` (`_` prefixes are skipped as slide entries):

```text
carousel/
├── slides/
│   ├── primitives/            # Copied from Style Skill for ./primitives imports (omit upstream repo from project)
│   ├── assets/                # Real product photos, logos, or generated visuals referenced via ./assets/...
│   ├── _theme.ts              # Brand & style tokens: palette, fonts, type scale, spacing, logo & footer switches
│   ├── _deck.ts               # Slide copy, order, media paths, and per-slide variants (.ts for Runner compatibility)
│   ├── _shared.tsx            # Optional shared layout helpers
│   ├── 01-cover.tsx           # Thin entry declaring export const previewCanvas = { width: 1080, height: 1350 }
│   └── 02-slide.tsx ...       # (or native .html slides declaring wildcrane-preview-canvas meta tag)
├── style-storyboard.yaml      # For brand-style Preview (points to slides/*.tsx or *.html)
├── storyboard.yaml            # For carousel Preview (slides/ during review; rendered/ on export)
├── publish-pack.md            # Channel-ready title/caption, body, hashtags, CTA, and alt text
└── rendered/                  # Generated only at Delivery or when media files are explicitly requested
```

- **Single-file edits**: adjust global fonts, type scale, palette, or logo styling in `_theme.ts` (`_theme.css` for HTML); edit copy, punctuation, or slide media in `_deck.ts`.
- **Native Runner compatibility**: TSX slides may use Tailwind classes, `react`, `react-icons/fi`, `clsx`, `tailwind-merge`, and inline SVG. Never import outside `slides/` (`../`) or import raw `.json` files directly.

## 4. Live Preview, Audit & Isolated Visual QA

```bash
# Full layout/typography audit + generate storyboard pointing to slides/
node <studio>/scripts/export-slides.mjs --slides carousel/slides --mode check --storyboard carousel/storyboard.yaml

# Targeted audit after single-slide or partial edits
node <studio>/scripts/export-slides.mjs --slides carousel/slides --mode check --only 02-slide,04-slide
```

- **Automated JSON checks**: flags `canvas-overflow`, `text-overflow`, `orphan-line`, `leading-punctuation`, `broken-word`, `text-overlap`, `broken-image`, and `image-distortion` in one headless Chromium run (pass `--strict` to fail on warnings).
- **Isolated visual QA**: never bulk-read high-res PNGs into the main context during routine tweaks. On the first full draft, style switch, or major redesign, export only affected slides to a temp folder and run a lightweight isolated visual subagent that returns a concise issue list.

## 5. Final Export at Delivery

1. **Style export script first**: run the export command in the Style Skill's `SKILL.md` (pass `--video` for animated styles).
2. **Static offline capture**: run `akb tool capture carousel/slides -o carousel/rendered` for static TSX/HTML decks.
3. **Animated or fallback exporter**: run `node <studio>/scripts/export-slides.mjs --slides carousel/slides --out carousel/rendered --mode export --video --storyboard carousel/storyboard.yaml --check` (append `--only <id>` for partial re-exports).
