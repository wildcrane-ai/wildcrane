# Asset

Show a file as a Preview with `<Asset src="asset:<file>" label="..." />` alone in a paragraph.
Inline and fenced examples remain text.

- **Label**: use a few words; an image's optional `alt` is its shipped caption and cannot contain `<`, `>` or its enclosing quote.
- **Device**: use a separate tag for each device view, with `device="mobile"` or `device="desktop"`; both may reference the same responsive page.
- **Variants**: versions of the same content on the same device share one tag with `variants='{"English": "asset:page.en.html", "中文": "asset:page.zh.html"}'`, with `src` shown first; alternatives stay separate tags.
- **Loop**: add `loop` for muted, looping video or HyperFrames playback without controls.
- **HyperFrames**: a `.hf.html` composition plays in its declared `data-width` and `data-height` and opens fullscreen. The Preview supplies GSAP and the HyperFrames runtime. Keep media, styles, and fonts at the relative paths used in the HTML and CSS.
- **Playable**: add `playable` for an interactive HTML game in a 16:9 sandboxed viewport with click-to-focus keyboard capture and fullscreen pointer lock.
- **Captions**: `captions` binds a UTF-8 SRT or WebVTT file to an audio or video Asset. The timecoded list seeks the player and highlights the current line. Both original files are available in the Asset menu.
- **Video overlay**: `overlay="asset:overlay.html"` shares a transparent HTML layer across versions. Use a JSON object keyed by exact `variants` labels for separate `.html` or `.htm` files. A missing or failed overlay leaves the video playable.
- **Tiled map**: a `.tmx` or `.tmj` `src` draws as a map; keep its `.tsx`/`.tsj` tilesets and images beside it, at the relative paths it names.
- **Sprite animation**: a TexturePacker JSON (Hash or Array) `src` plays as an animation; keep its sheet image beside it, at the relative path `meta.image` names.
- **Web page**: HTML loads discoverable relative files. Add `bundle="asset:site/"` to include every file in that directory, including dynamic imports and fetch paths. Use `src` for its entrypoint or omit it for `index.html`. Bundles support other multi-file Assets too.
- **Mermaid**: a `.mmd` or `.mermaid` `src` draws a diagram and shows its source if it cannot render.
- **Media**: larger or incompatible media is prepared in the background. The source computer can play the original when the browser allows local access.
- **Documents**: PDF, DOCX, and PPTX open in a read-only viewer with page and zoom controls. DOCX and PPTX previews use LibreOffice and the fonts installed on the Runner. The original remains downloadable.
- **3D models**: a self-contained `.glb` or a `.blend` with saved meshes opens in a read-only viewer with rotation, zoom, reset, and original-file download.
- **Excel**: a `.xlsx` draws a read-only workbook with sheet tabs, formulas, and saved results.
- **Text**: code and other text files show as highlighted text; a `.diff` or `.patch` shows its added and removed lines.

### Audio and video captions

Save the media and caption files with the task and add an Asset in its Preview. Video captions appear in the timecoded list. An optional `overlay` still controls the video layer.

```html
<Asset src="asset:interview.mp3" captions="asset:interview.vtt" label="Interview" />
```

For `variants`, give `captions` exactly the same labels and a caption path for each version.

```html
<Asset src="asset:demo.en.mp4" variants='{"English":"asset:demo.en.mp4","中文":"asset:demo.zh.mp4"}' captions='{"English":"asset:demo.en.srt","中文":"asset:demo.zh.srt"}' label="Demo" />
```

### Video overlay

Overlay HTML and CSS use the video's original dimensions. Keep linked files at paths relative to the HTML file. Scripts are disabled. Time bounds are in seconds, with the start included and the end excluded. Visual elements may omit either bound to start at zero or continue through the end.

```html
<Asset src="asset:demo.mp4" label="Demo" overlay="asset:overlay.html" />
```

In `overlay.html`:

```html
<div data-overlay-start="1.25" data-overlay-end="3.5"
     style="position:absolute; left:6%; bottom:12%; font-size:48px; color:white">
  <img src="images/star.png" width="48" alt=""> <strong style="color:gold">New</strong> chapter
</div>
<audio src="audio/line-01.mp3" data-overlay-start="1.25" data-overlay-end="3.5"
       data-overlay-volume="0.8" data-overlay-offset="0.15"></audio>
```

Each `<audio src>` requires a task-local file and finite nonnegative start and end times, with start before end. Optional `data-overlay-volume` is a linear multiplier from 0 to 1 (default 1). Optional `data-overlay-offset` is the start position within the audio file in seconds (default 0). Overlapping segments mix with the video's original audio. Missing or undecodable segments are skipped.

Language variants can point to the same video and use separate overlay HTML files. The Asset menu downloads the original video. Mix the approved segments locally for a finished MP4.
