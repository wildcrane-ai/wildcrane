#!/usr/bin/env node

import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { escapeHtml, parseCues, relativeHref } from "./captions.mjs";

const exec = promisify(execFile);
const usage = "Usage: node scripts/init.mjs --video <source.mp4> [--cues <cues.json|subtitles.vtt|subtitles.srt>] [--css <style.css>] [--start <seconds>] [--duration <seconds>] [--out <subtitles.hf.html>]";
const seconds = (value) => Number(value.toFixed(9));

async function probeVideo(video) {
  const { stdout } = await exec("ffprobe", [
    "-v", "error", "-show_entries",
    "stream=codec_type,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate,duration:stream_disposition=attached_pic:stream_side_data=rotation:format=duration",
    "-of", "json", video,
  ]);
  const { streams, format } = JSON.parse(stdout);
  const stream = streams?.find((item) => item.codec_type === "video" && !item.disposition?.attached_pic);
  if (!stream?.width || !stream.height) throw new Error("The source has no video stream.");

  let { width, height } = stream;
  const [sarWidth, sarHeight] = (stream.sample_aspect_ratio ?? "").split(":").map(Number);
  if (sarWidth > sarHeight && sarHeight > 0) width = Math.round(width * sarWidth / sarHeight);
  if (sarHeight > sarWidth && sarWidth > 0) height = Math.round(height * sarHeight / sarWidth);
  const rotation = stream.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? 0;
  if (Math.abs(rotation % 180) === 90) [width, height] = [height, width];

  const rate = [stream.avg_frame_rate, stream.r_frame_rate].find((value) => /^[1-9]\d*\/[1-9]\d*$/.test(value));
  if (!rate) throw new Error("Could not read the video frame rate.");
  const fps = rate.replace(/\/1$/, "");
  const duration = Number(stream.duration) || Number(format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("Could not read the video duration.");
  return { width, height, fps, duration, hasAudio: streams.some((item) => item.codec_type === "audio") };
}

function hasTiming(cue) {
  return Number.isSafeInteger(cue?.start_ms) && Number.isSafeInteger(cue.end_ms)
    && cue.start_ms >= 0 && cue.end_ms > cue.start_ms;
}

async function loadCues(path) {
  if (!path) return [{ text: "Sample subtitle", start_ms: 0, end_ms: 2000 }];
  const source = await readFile(path, "utf8");
  const extension = extname(path).toLowerCase();
  if (extension === ".vtt" || extension === ".srt") {
    const cues = parseCues(source);
    if (!cues.length) throw new Error(`No valid cues found in ${path}.`);
    return cues;
  }
  if (extension !== ".json") throw new Error("Expected JSON, WebVTT or SRT cues.");
  const { segments } = JSON.parse(source.replace(/^\uFEFF/, "")) ?? {};
  if (!Array.isArray(segments)) throw new Error("Expected a JSON segments array.");
  for (const [index, segment] of segments.entries()) {
    if (!hasTiming(segment) || typeof segment.text !== "string" || !segment.text.trim()) {
      throw new Error(`Invalid text or millisecond timing for segment ${index + 1}.`);
    }
  }
  return segments.sort((a, b) => a.start_ms - b.start_ms);
}

function cueContent(cue) {
  if (!Array.isArray(cue.words) || !cue.words.length) return escapeHtml(cue.text);
  let cursor = 0;
  let previousEnd = cue.start_ms;
  let html = "";
  for (const word of cue.words) {
    if (!hasTiming(word) || word.start_ms < previousEnd || word.end_ms > cue.end_ms
        || typeof word.text !== "string" || !word.text.trim()) return escapeHtml(cue.text);
    const index = cue.text.indexOf(word.text, cursor);
    if (index === -1) return escapeHtml(cue.text);
    html += escapeHtml(cue.text.slice(cursor, index));
    html += `<span class="word" data-word-start="${word.start_ms / 1000}" data-word-end="${word.end_ms / 1000}">${escapeHtml(word.text)}</span>`;
    cursor = index + word.text.length;
    previousEnd = word.end_ms;
  }
  return html + escapeHtml(cue.text.slice(cursor));
}

function cueClips(cues, start, duration) {
  const laneEnds = [];
  return cues.flatMap((cue, index) => {
    const sourceStart = cue.start_ms / 1000;
    const sourceEnd = cue.end_ms / 1000;
    const from = seconds(Math.max(0, sourceStart - start));
    const to = seconds(Math.min(duration, sourceEnd - start));
    if (to <= from) return [];
    let lane = laneEnds.findIndex((end) => end <= from);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = to;
    return `      <span id="cue-${index + 1}" class="subtitle-clip" data-source-start="${sourceStart}" data-source-end="${sourceEnd}" style="--cue-lane:${lane}"><span class="cue">${cueContent(cue)}</span></span>`;
  });
}

function buildHtml({ width, height, fps, start, duration, hasAudio, videoSrc, cssHref, cues }) {
  const clips = cueClips(cues, start, duration);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Video subtitles</title>
  ${clips.length ? '<script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>' : ""}
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; overflow: hidden; background: #000; }
    #root { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; }
    #video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
    .subtitle-layer {
      position: absolute;
      inset: 0;
      pointer-events: none;
      --subtitle-color: #fff;
      --subtitle-highlight: #ffd54f;
      --subtitle-rise: 0.5em;
      --subtitle-grow: 0;
      font: 600 ${Math.max(12, Math.round(Math.min(height * 0.045, width * 0.06)))}px/1.35 system-ui, sans-serif;
    }
    .subtitle-clip {
      position: absolute;
      inset: auto 10% calc(10% + var(--cue-lane) * 3.3em);
      display: grid;
      justify-items: center;
    }
    .cue {
      max-width: 100%;
      padding: 0.18em 0.5em;
      border-radius: 0.25em;
      background: rgb(0 0 0 / 82%);
      color: var(--subtitle-color);
      text-align: center;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      opacity: 0;
      translate: 0 calc(var(--subtitle-rise) * var(--entering, 0));
      scale: calc(1 + var(--subtitle-grow) * var(--entering, 0));
    }
    .word {
      --highlighted: 0;
      color: color-mix(in srgb, var(--subtitle-highlight) calc(var(--highlighted) * 100%), currentColor);
    }
  </style>${cssHref ? `\n  <link rel="stylesheet" href="${cssHref}">` : ""}
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-width="${width}" data-height="${height}" data-fps="${fps}" data-duration="${duration}"${clips.length ? "" : ' data-no-timeline="true"'}>
    <video id="video" class="clip" src="${videoSrc}" data-start="0" data-duration="${duration}" data-media-start="${start}" data-track-index="0" ${hasAudio ? 'data-has-audio="true"' : "muted"} playsinline></video>
    ${clips.length ? `<div id="subtitles" class="clip subtitle-layer" data-start="0" data-duration="${duration}" data-track-index="1" data-track-kind="captions">
${clips.join("\n")}
    </div>` : ""}
  </div>${clips.length ? timeline : ""}
</body>
</html>
`;
}

const timeline = `
  <script>
    const sourceStart = Number(document.querySelector("#video").dataset.mediaStart);
    const duration = Number(document.querySelector("#root").dataset.duration);
    const tl = gsap.timeline({ paused: true });
    const local = (time) => Math.round((time - sourceStart) * 1e9) / 1e9;

    for (const clip of document.querySelectorAll(".subtitle-clip")) {
      const cue = clip.querySelector(".cue");
      const start = local(Number(clip.dataset.sourceStart));
      const end = local(Number(clip.dataset.sourceEnd));
      const enter = Math.min(0.18, (end - start) / 3);
      const exit = Math.min(0.12, (end - start) / 3);

      // Sample the same source-clock fade in both a style clip and a full render.
      const fade = (from, length, entering) => {
        const first = Math.max(0, from);
        const last = Math.min(duration, from + length);
        if (last <= first) return;
        const state = (time) => {
          const progress = (time - from) / length;
          return { opacity: entering ? progress : 1 - progress, "--entering": entering ? 1 - progress : 0 };
        };
        tl.fromTo(cue, state(first), { ...state(last), duration: last - first, ease: "none", immediateRender: false }, first);
      };
      if (start + enter <= 0) tl.set(cue, { opacity: 1 }, 0);
      fade(start, enter, true);
      fade(end - exit, exit, false);

      for (const word of cue.querySelectorAll(".word")) {
        const from = local(Number(word.dataset.wordStart));
        const to = local(Number(word.dataset.wordEnd));
        if (to <= 0 || from >= duration) continue;
        tl.set(word, { "--highlighted": 1 }, Math.max(0, from));
        if (to < duration) tl.set(word, { "--highlighted": 0 }, to);
      }
    }

    window.__timelines = window.__timelines || {};
    window.__timelines.main = tl;
  </script>`;

async function main() {
  const { values } = parseArgs({ options: {
    video: { type: "string" }, cues: { type: "string" }, css: { type: "string" },
    start: { type: "string" }, duration: { type: "string" }, out: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) return console.log(usage);
  if (!values.video) throw new Error(usage);

  const video = resolve(values.video);
  const output = resolve(values.out ?? resolve(dirname(video), "subtitles.hf.html"));
  const dir = dirname(output);
  const css = values.css ? resolve(values.css) : null;
  if ([video, css, values.cues && resolve(values.cues)].includes(output)) {
    throw new Error("Choose a separate output HTML file.");
  }
  if (css) await access(css);
  const [media, cues] = await Promise.all([probeVideo(video), loadCues(values.cues)]);
  const start = seconds(Number(values.start ?? 0));
  if (!Number.isFinite(start) || start < 0 || start >= media.duration) throw new Error("Invalid --start for the source duration.");
  const requested = Number(values.duration ?? (media.duration - start));
  const duration = seconds(Math.min(requested, media.duration - start));
  if (!Number.isFinite(requested) || duration <= 0) throw new Error("Invalid --duration.");

  await mkdir(dir, { recursive: true });
  await writeFile(output, buildHtml({
    ...media, start, duration, cues, videoSrc: relativeHref(dir, video), cssHref: css ? relativeHref(dir, css) : "",
  }));
  console.log(`Wrote ${output} (${media.width}x${media.height} @ ${media.fps} fps, ${start}s–${seconds(start + duration)}s)`);
}

main().catch((error) => {
  console.error(`Animated subtitles: ${error.message}`);
  process.exitCode = 1;
});
