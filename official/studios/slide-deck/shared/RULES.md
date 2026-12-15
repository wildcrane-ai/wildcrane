## The source

- **Narrative**: the deck reads as one argument, one message per slide with short copy; put
  each slide's speaker notes in `notes`.
- **Source** — Keep one `deck.yaml` per deck, with stable slide IDs, canvas `size` and
  file paths relative to the source. Edit that file and the pages, then regenerate the preview.
- **Tools** — Copy the scripts you need and `shared/scripts/package.json` to one scratch
  folder. Run `npm install --ignore-scripts` there once.
- **Preview** — Run `node validate-storyboard.mjs <path/to/deck.yaml> --write-preview`
  to validate the source and write `storyboard.yaml` plus `notes.md` when there are notes.
  Use one Asset per page in source order, following `$WILDCRANE_DOCS_DIR/components/Storyboard.md`.
- **Check** — Run `akb task validate <card id>` after updating the card and fix every diagnostic.

## Pages

- **Pages** — Write each slide as `pages/<slide id>.html` or `.tsx` and set `preview.src`
  in the deck source. Declare the fixed canvas on the page at `size` as in
  `$WILDCRANE_DOCS_DIR/components/Asset.md`. Keep slide text and design in the pages.
- **Assets**: load fonts and images from the asset folder, never from system fonts or the
  network, so the preview and the export match.
- **Consistency**: slides of one type share a stylesheet or component, with the same layout,
  margins and type sizes.
- **Fit**: check every page in a browser at `size` for overflow and collisions; a fix that
  needs shorter copy is a content change.
