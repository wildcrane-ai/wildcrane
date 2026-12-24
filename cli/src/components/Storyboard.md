# Storyboard

`<Storyboard src="asset:storyboard.yaml" label="..." />`

Write a non-empty YAML list (`.yaml` or `.yml`) in display order. Each item accepts only Asset parameters (`$WILDCRANE_DOCS_DIR/components/Asset.md`). Use YAML booleans and mappings. Keep task-asset paths relative to the YAML file, or use `project:<rel-path>` to reference existing project files read-only without copying.

```yaml
- src: cover.png
  label: Cover
  alt: A crane above a lake
- src: demo.mp4
  label: Demo
  loop: true
- src: home.tsx
  label: Home
  frame: responsive
```

The tag's `label` is optional. Shared SDK controls carry across items and into fullscreen.
