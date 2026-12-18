---
name: ui-mockup
description: Build, frame, and validate offline UI screen mockups (TSX from existing product source or static HTML) for review.
---

# UI mockup

## Build

- **Copy the source**: For existing product screens, copy the real components, imported files and global stylesheet into the task's Asset folder. Keep supporting filenames, import the stylesheet from the entry, and rewrite aliases and external paths to local relative imports.
- **Preserve the design**: Change only the requested areas. Keep the product theme and surrounding context, share the copied frame across states, and make changed layouts, controls and copy implementation-ready. Render terminal output as monospaced text.
- **Freeze the state**: Remove fetching, server actions, file and board reads, storage, timers, hooks, `"use client"` and interaction handlers. Use fixed sample data for the state shown.
- **Entry and styles**: Default-export product screens from a lowercase, dash-separated `.tsx` file (convert Vue or Svelte to TSX and plain CSS, preserving markup and classes), or save a static `.html` entry with locally compiled CSS. When using Tailwind in static HTML, use Tailwind utilities for new styles and run the project's or template's Tailwind build so the HTML links locally compiled CSS.
- **Render offline**: Keep network access and `node:` imports out and keep assets local. TSX supports React without hooks, `react-icons/{fi,fa,si}`, `next/{link,image,navigation}`, `clsx`, `tailwind-merge` and `class-variance-authority` (copy or remove other dependencies). Use CSS animation and add one inline script only if the requested motion requires it.

## Check and submit

- **Show**: Add one Asset per screen with a short label in the board's language and the mockup file as its `src` (`asset:<screen>.tsx` or `asset:<page>.html`). Use `variants` on the same Asset for language choices. Group three or more related screens in a Set.
- **Framing**: Add `frame="responsive"` (or `frame="responsive-full"` for full height) on multi-device or full-page HTML and TSX screens (leave device chrome and safe areas to the frame). Omit `frame` and canvas size for standalone components or partial UI so they render 1:1 and auto-fit content height. Declare a canvas size (`$WILDCRANE_DOCS_DIR/components/Asset.md`) only for fixed-size designs. Follow explicit single-device requirements.
- **Check**: Run `akb task validate <id>`, render mockups to PNG in a temporary folder outside the Asset folder with `akb tool capture <paths...> -o <dir>` (`--viewport`, `--full-page` as needed), and inspect every device size and language. Fix validation and layout issues before submitting.
