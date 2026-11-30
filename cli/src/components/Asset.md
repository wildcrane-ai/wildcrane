# Asset

`<Asset src="asset:home.en.html" label="Home" />`

- Keep `label` short. Use the image's intended alternative text as `alt`. Leave out angle brackets and the enclosing quote.
- A webpage Asset shows one viewport. Use `device="mobile"` for a phone or omit `device` for desktop (`device="desktop"`). Separate tags can use the same responsive page.
- Use `variants='{"English":"asset:home.en.html","中文":"asset:home.zh.html"}'` for two or more versions of the same content on one device. Include the `src` value as the default. Show alternatives as separate Assets.
- Add `bundle="asset:site/"` for a directory with dependencies such as dynamic imports or fetches. Keep their relative paths. Use `src` for the entry file or omit it for `index.html` or `index.htm`.
- Add `loop` for muted, control-free looping of a video or `.hf.html` composition. HyperFrames opens fullscreen at its declared `data-width` and `data-height`. The preview supplies GSAP and the runtime.
- Add `playable` for an interactive HTML game in a sandboxed 16:9 viewport with click-to-focus and fullscreen pointer lock.
- Add `captions="asset:clip.vtt"` for a seekable transcript from a UTF-8 SRT or WebVTT file on audio or video. With `variants`, supply a JSON object mapping every exact variant label to its captions file.
- For a `.tmx` or `.tmj` map, keep tilesets and images at their referenced paths. For TexturePacker JSON (Hash or Array), keep the sheet image at `meta.image`.
- Use self-contained `.glb` files or `.blend` files with saved meshes. DOCX and PPTX render with LibreOffice and the Runner's fonts.
- Run `akb components` for supported formats, including Markdown, Mermaid, text and diffs, workbooks, and CSV/TSV. Media may need background preparation. Download originals from the Asset menu.

## Video overlay

Add `overlay="asset:overlay.html"` for a shared layer or supply a JSON object mapping exact variant labels to separate `.html` or `.htm` files. Variants can reuse one video.

Use the video's original dimensions and relative paths. Scripts are disabled. Set `data-overlay-start` and `data-overlay-end` in seconds (start inclusive, end exclusive). Visual elements default to zero and the end of playback.

```html
<div data-overlay-start="1.25" data-overlay-end="3.5">New chapter</div>
<audio src="audio/line-01.mp3" data-overlay-start="1.25" data-overlay-end="3.5"
       data-overlay-volume="0.8" data-overlay-offset="0.15"></audio>
```

Each audio clip needs a task-local file and finite nonnegative times with start before end. Volume is a multiplier from 0 to 1 (default 1). Offset is a nonnegative position in the audio file in seconds (default 0). Valid clips mix with the original audio. The Asset menu downloads the original video. Mix approved audio locally for the final MP4.
