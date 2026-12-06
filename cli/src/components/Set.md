# Set

Put one `<Asset ... />` per line between `<Set label="...">` and `</Set>`. Use a Set for three or more related items. Show one or two other items as standalone Assets.

- Set `frame` on individual Assets when needed. See `$WILDCRANE_DOCS_DIR/components/Asset.md`. Shared SDK header selections carry across items.
- Give a text file and its `.diff` or `.patch` the same label to pair them in one item.
- Use Asset previews as items. Show Compare and Storyboard previews outside Sets.
- HyperFrames Assets use `frame="motion"`. Tiles show the first frame and play silently if `loop` is present. Open an Asset for playback controls and aspect options.
