# Preview formats

A Preview shows a real output for review. In a task, write the result inside the matching `<Preview id="…">` block and use a component to display its files.

## Choose a component

| Component | Use it for |
| --- | --- |
| `Asset` | One file, such as a web page, image, video, document or code diff. |
| `Compare` | Two versions side by side, such as a layout before and after a change. |
| `Set` | Related files. |
| `Storyboard` | An ordered list of Assets in a YAML file (`.yaml` or `.yml`). |

## Supported files

| Output | Formats |
| --- | --- |
| Images | PNG, JPG/JPEG, GIF, WebP, SVG, BMP, TIF/TIFF, AVIF and HEIC/HEIF. |
| Web | HTML/HTM (including HyperFrames with `frame="motion"`) and TSX built by the Runner. |
| Video and audio | MP4, WebM, MOV, AVI, MKV, M4A, AAC, MP3, WAV, OGG, OPUS, FLAC and AIFF. Playback depends on browser support. |
| Markdown and documents | MD/MDX and PDF. The Runner prepares DOCX and PPTX for viewing. |
| Tables and workbooks | XLSX, CSV and TSV. |
| Diagrams | Mermaid in Markdown, or `.mmd` and `.mermaid` files. |
| 3D | Self-contained GLB. |
| Diffs and source | DIFF/PATCH, plain text, and code such as JSON and YAML. |

## Add a webpage Preview

Save the page with the task's assets and reference it in an Asset. Use a built-in `frame` for responsive review — see [Preview frames](/docs/preview-frames) (`$WILDCRANE_DOCS_DIR/preview-frames.md`) and `$WILDCRANE_DOCS_DIR/components/index.md`.

```markdown
<Preview id="layout">
<Asset src="asset:page.html" label="Page" frame="responsive" />
</Preview>
```

## Customize a Preview Frame

When built-in `Asset` renderers and preset frames (`responsive`, `responsive-full`, `motion`) cannot express how a reviewer evaluates a domain-specific output — such as toggling layers in a CAD drawing, auditioning timed narration beside per-shot media, or reading an article inside a target platform's mobile shell — build a custom Preview Frame.

A custom Preview Frame is a self-contained HTML viewer (one `.html` file or a `bundle` folder with local scripts, styles, and data) that runs inside a sandboxed `iframe`. Omit `frame` on `Asset` so your viewer owns the stage while WildCrane connects it to toolbar controls, sizing, shared state, and playback through the Preview Frame SDK (`window.wildcranePreview`), and keeps `Set`, `Compare`, `Storyboard`, fullscreen, and downloads working automatically.

```markdown
<Preview id="media">
<Asset bundle="asset:media/" label="Shot media" />
</Preview>
```

See [Build a custom frame](/docs/preview-frames#build-a-custom-frame) (`$WILDCRANE_DOCS_DIR/preview-frames.md`) for real Studio examples, sandboxed `iframe` constraints, SDK controls, and Studio packaging with `buildPreviews`.

> [!NOTE]
> Use a `bundle` for a page that loads files dynamically. Keep dependencies at their relative paths. Video can include captions and timed overlays. Read `$WILDCRANE_DOCS_DIR/components/index.md` for the current format list, or the files in `$WILDCRANE_DOCS_DIR/components` for complete usage.
