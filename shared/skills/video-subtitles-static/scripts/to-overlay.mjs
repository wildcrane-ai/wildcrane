#!/usr/bin/env node

import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, resolve, win32 } from "node:path";
import { parseArgs } from "node:util";
import { escapeHtml, parseCues, relativeHref } from "./captions.mjs";

const usage = "Usage: node scripts/to-overlay.mjs --input <subtitles.vtt|srt> --out <overlay.html> [--audio-manifest <audio.json>] [--template <dir> | --css <style.css>]";

async function templateFiles(dir) {
  const manifest = resolve(dir, "template.md");
  const css = resolve(dir, "style.css");
  const text = await readFile(manifest, "utf8");
  const frontmatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
  if (!/^category:[ \t]*(?:subtitle-static|"subtitle-static"|'subtitle-static')[ \t]*(?:#.*)?$/m.test(frontmatter ?? "")) {
    throw new Error(`${manifest} must declare category: subtitle-static.`);
  }
  if (!(await stat(css)).isFile()) throw new Error(`${css} must be a file.`);
  return { manifest, css };
}

async function audioTags(manifest, output) {
  const clips = JSON.parse(await readFile(manifest, "utf8"));
  if (!Array.isArray(clips)) throw new Error("The audio manifest must be a JSON array.");
  return clips.map((clip, index) => {
    const { src, start, end, volume, offset } = clip ?? {};
    const seconds = (value) => Number.isFinite(value) && value >= 0;
    const invalid = (field) => { throw new Error(`Audio manifest entry ${index + 1}: invalid ${field}.`); };
    if (typeof src !== "string" || !src.trim() || src !== src.trim() || isAbsolute(src) || win32.isAbsolute(src) ||
        /^[a-z][\w+.-]*:/i.test(src) || /[\\\0]/.test(src)) invalid("src (expected a relative file path)");
    if (!seconds(start) || !seconds(end) || start >= end) invalid("start or end");
    if (volume !== undefined && (!seconds(volume) || volume > 1)) invalid("volume");
    if (offset !== undefined && !seconds(offset)) invalid("offset");
    const source = resolve(dirname(manifest), src);
    if (source === output) invalid("src (the output would overwrite it)");
    const optional = [volume === undefined ? "" : ` data-overlay-volume="${volume}"`,
      offset === undefined ? "" : ` data-overlay-offset="${offset}"`].join("");
    return `  <audio src="${relativeHref(dirname(output), source)}" data-overlay-start="${start}" data-overlay-end="${end}"${optional}></audio>\n`;
  }).join("");
}

function buildHtml(cues, cssHref, audio) {
  const divs = cues.map(({ start_ms, end_ms, text }) => {
    const html = escapeHtml(text).replaceAll("\n", "<br>");
    return `    <div class="cue" data-overlay-start="${start_ms / 1000}" data-overlay-end="${end_ms / 1000}"><span class="cue-text">${html}</span></div>`;
  });

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    html, body { margin: 0; overflow: hidden; }
    .subtitle-layer {
      position: absolute;
      inset: auto 10% 10%;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.2em;
      font: 600 clamp(12px, min(4.5vh, 6vw), 80px)/1.35 system-ui, sans-serif;
      text-align: center;
    }
    .cue {
      box-sizing: border-box;
      max-width: 100%;
      overflow-wrap: anywhere;
      padding: 0.15em 0.45em;
      border-radius: 0.22em;
      color: #fff;
      background: rgb(0 0 0 / 80%);
    }
  </style>${cssHref ? `\n  <link rel="stylesheet" href="${cssHref}">` : ""}
</head>
<body>
  <div class="subtitle-layer">
${divs.join("\n")}
  </div>
${audio}</body>
</html>
`;
}

async function main() {
  const { values } = parseArgs({ options: {
    input: { type: "string" }, out: { type: "string" }, css: { type: "string" }, help: { type: "boolean" },
    template: { type: "string" },
    "audio-manifest": { type: "string" },
  } });
  if (values.help) return console.log(usage);
  if (!values.input || !values.out) throw new Error(usage);
  if (values.css !== undefined && values.template !== undefined) throw new Error("Choose either --template or --css.");
  if (![".vtt", ".srt"].includes(extname(values.input).toLowerCase())) throw new Error("Expected a WebVTT or SRT file.");

  const output = resolve(values.out);
  const dir = dirname(output);
  const template = values.template !== undefined ? await templateFiles(values.template) : null;
  const css = template?.css ?? (values.css ? resolve(values.css) : null);
  const manifest = values["audio-manifest"] ? resolve(values["audio-manifest"]) : null;
  if ([resolve(values.input), template?.manifest, css, manifest].includes(output)) throw new Error("Choose a separate output HTML file.");
  if (css) await access(css);
  const cues = parseCues(await readFile(values.input, "utf8"));
  if (!cues.length) throw new Error(`No valid cues found in ${values.input}.`);
  const audio = manifest ? await audioTags(manifest, output) : "";

  await mkdir(dir, { recursive: true });
  await writeFile(output, buildHtml(cues, css ? relativeHref(dir, css) : "", audio));
  console.log(`Wrote ${output} (${cues.length} cues)`);
}

main().catch((error) => {
  console.error(`Static subtitles: ${error.message}`);
  process.exitCode = 1;
});
