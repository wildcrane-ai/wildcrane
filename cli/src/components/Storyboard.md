# Storyboard

`<Storyboard src="asset:storyboard.json" label="..." />`

Follow the producing Studio's contract and validator for shots or slides. Keep IDs stable and reference files with `frames[].src` for shots or `preview.src` for slides. Use Asset previews for frames. Put Compare and Storyboard previews in separate blocks.

Use `size` with `width` and `height` (default 1920 × 1080) for unframed HTML slides. Add `frame="<name>"` (`$WILDCRANE_DOCS_DIR/components/index.md`, `$WILDCRANE_DOCS_DIR/preview-frames.md`) to apply a built-in frame to eligible HTML/TSX pages; screenshot frames keep their own layout. Shared SDK controls carry across pages and into fullscreen. The tag's `label` is optional.
