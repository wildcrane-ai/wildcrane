#!/usr/bin/env node

import { execFile, spawn } from "node:child_process";
import { link, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const overlayOrigin = "https://overlay.invalid";
const usage = "Usage: node burn-in.mjs --video <video-file> --overlay <overlay.html> --output <output.mp4> [--crf <0-51>]";

async function probeVideo(video) {
  const { stdout } = await exec("ffprobe", [
    "-v", "error", "-select_streams", "V:0",
    "-show_entries", "stream=index,width,height,sample_aspect_ratio,time_base,start_pts,duration_ts:stream_side_data=rotation:format=start_time,duration",
    "-of", "json", video,
  ]);
  const { streams, format } = JSON.parse(stdout);
  const stream = streams[0];
  if (!stream?.width || !stream.height) throw new Error("The source has no video stream.");

  let { width, height } = stream;
  const [sarWidth, sarHeight] = (stream.sample_aspect_ratio ?? "").split(":").map(Number);
  if (sarWidth > sarHeight && sarHeight > 0) width = Math.round(width * sarWidth / sarHeight);
  if (sarHeight > sarWidth && sarWidth > 0) height = Math.round(height * sarHeight / sarWidth);
  const rotation = stream.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? 0;
  if (Math.abs(rotation % 180) === 90) [width, height] = [height, width];

  const [tickSize, ticksPerSecond] = stream.time_base.split("/").map(Number);
  const origin = Math.round((Number(format.start_time) || 0) * ticksPerSecond / tickSize);
  const endTick = (Number(stream.start_pts) - origin + Number(stream.duration_ts)) * tickSize;
  const end = endTick > 0 ? endTick / ticksPerSecond : Number(format.duration);
  return { index: stream.index, width, height, ticksPerSecond, endTick, end };
}

async function renderOverlay(htmlPath, html, { width, height, ticksPerSecond, end }, directory) {
  const require = createRequire(import.meta.url);
  let chromium;
  try {
    const module = require.resolve("playwright", { paths: [dirname(fileURLToPath(import.meta.url)), process.cwd()] });
    ({ chromium } = require(module));
  } catch (cause) {
    throw new Error("Playwright is required. Install it and run npx playwright install chromium.", { cause });
  }

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    const source = overlayOrigin + pathToFileURL(htmlPath).pathname;
    let assetError;
    let documentHtml;
    await page.route("**/*", async (route) => {
      if (!documentHtml) {
        await route.abort();
        return;
      }
      const url = new URL(route.request().url());
      if (route.request().isNavigationRequest() && url.href === source) {
        await route.fulfill({
          contentType: "text/html; charset=utf-8",
          headers: {
            "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; base-uri 'none'; form-action 'none'",
          },
          body: documentHtml,
        });
        return;
      }
      let asset = url.href;
      try {
        if (url.origin !== overlayOrigin || !["image", "stylesheet", "font"].includes(route.request().resourceType())) {
          throw new Error("Expected a local image, stylesheet, or font.");
        }
        asset = fileURLToPath(`file://${url.pathname}`);
        await route.fulfill({ path: asset });
      } catch (cause) {
        assetError ??= new Error(`Could not load overlay asset ${asset}: ${cause.message}`, { cause });
        await route.abort();
      }
    });
    documentHtml = await page.evaluate((input) => {
      const doc = new DOMParser().parseFromString(input, "text/html");
      for (const meta of doc.querySelectorAll('meta[http-equiv="refresh" i]')) meta.remove();
      doc.head.insertAdjacentHTML("afterbegin", "<style>html, body { margin: 0; overflow: hidden; }</style>");
      return "<!doctype html>" + doc.documentElement.outerHTML;
    }, html);

    const pending = new Map();
    page.on("request", (request) => {
      let complete;
      const promise = new Promise((resolve) => { complete = resolve; });
      pending.set(request, { promise, complete });
    });
    const finishRequest = (request) => {
      const entry = pending.get(request);
      pending.delete(request);
      entry?.complete();
      return entry;
    };
    page.on("requestfinished", finishRequest);
    page.on("requestfailed", (request) => {
      if (finishRequest(request)) {
        assetError ??= new Error(`Could not load overlay asset ${request.url()}: ${request.failure()?.errorText}`);
      }
    });
    await page.goto(source);

    const changes = await page.evaluate(() => {
      function seconds(value, fallback) {
        if (value === null) return fallback;
        const time = value.trim() ? Number(value) : NaN;
        return Number.isFinite(time) && time >= 0 ? time : NaN;
      }

      const nodes = Array.from(document.querySelectorAll("[data-overlay-start], [data-overlay-end]"), (node) => ({
        node,
        start: seconds(node.getAttribute("data-overlay-start"), 0),
        end: seconds(node.getAttribute("data-overlay-end"), Infinity),
        display: node.style.getPropertyValue("display"),
        priority: node.style.getPropertyPriority("display"),
      }));
      window.seekOverlay = async (time) => {
        for (const { node, start, end, display, priority } of nodes) {
          const visible = time >= start && time < end;
          node.toggleAttribute("hidden", !visible);
          if (visible) node.style.setProperty("display", display, priority);
          else node.style.setProperty("display", "none", "important");
        }
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        await document.fonts.ready;
        for (const font of document.fonts) {
          if (font.status === "error") throw new Error(`Could not load overlay font ${font.family}`);
        }
      };

      return nodes.filter(({ start, end }) => start < end).flatMap(({ start, end }) => [start, end]);
    });

    const timesByTick = new Map([[0, 0]]);
    for (const time of changes.sort((a, b) => a - b)) {
      if (!Number.isFinite(time) || (end > 0 && time >= end)) continue;
      const lower = Math.floor(time * ticksPerSecond);
      const tick = lower / ticksPerSecond < time ? lower + 1 : lower;
      if (!Number.isSafeInteger(tick)) continue;
      timesByTick.set(tick, time);
    }

    const ticks = [];
    for (const [tick, time] of timesByTick) {
      try {
        await page.evaluate((time) => window.seekOverlay(time), time);
        while (pending.size) await Promise.all(Array.from(pending.values(), ({ promise }) => promise));
        if (assetError) throw assetError;
        await page.evaluate(async () => {
          await Promise.all(Array.from(document.images, async (img) => {
            if (!img.currentSrc && !img.getAttribute("src") && !img.getAttribute("srcset")) return;
            img.loading = "eager";
            try {
              await img.decode();
            } catch {
              throw new Error(`Could not load overlay image ${img.currentSrc || img.src}`);
            }
          }));
        });
      } catch (cause) {
        throw assetError ?? cause;
      }
      await page.screenshot({ path: join(directory, `${ticks.length}.png`), omitBackground: true, animations: "disabled" });
      if (assetError) throw assetError;
      ticks.push(tick);
    }
    return ticks;
  } finally {
    await browser.close();
  }
}

// Assign each PNG its exact change timestamp without sampling at a constant frame rate.
function timestampExpression(ticks, first = 0, last = ticks.length) {
  if (last - first === 1) return String(ticks[first]);
  const mid = Math.floor((first + last) / 2);
  return `if(lt(N,${mid}),${timestampExpression(ticks, first, mid)},${timestampExpression(ticks, mid, last)})`;
}

async function composite(video, { index, width, height, ticksPerSecond, endTick }, ticks, crf, directory, output) {
  const timeBase = `1/${ticksPerSecond}`;
  const movieTimescale = ticksPerSecond * Math.ceil(1000 / ticksPerSecond);
  const pixelFormat = width % 2 || height % 2 ? "yuv444p" : "yuv420p";
  const filter = join(directory, "filter.txt");
  // Keep the layer available through EOF so only the picture can end the composite.
  await writeFile(filter, [
    `[0:${index}]scale=${width}:${height},setsar=1,settb=${timeBase}[source]`,
    `[1:v]settb=${timeBase},setpts='${timestampExpression(ticks)}',tpad=stop=-1:stop_mode=clone[layer]`,
    "[source][layer]overlay=format=yuv444:alpha=straight:shortest=1[out]",
  ].join(";\n"));

  const args = [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-xerror", "-copyts", "-start_at_zero",
    "-i", video, "-framerate", "1", "-start_number", "0", "-i", "%d.png",
    "-filter_complex_script", filter, "-map", "[out]", "-map", "0:a?",
    "-c:v", "libx264", "-crf", String(crf), "-pix_fmt", pixelFormat, "-bf", "0",
    "-fps_mode", "passthrough", "-enc_time_base", timeBase, "-video_track_timescale", String(ticksPerSecond),
  ];
  // With frames in presentation order, keep the final frame through the source track's end.
  if (endTick > 0) {
    args.push("-bsf:v", `setts=duration='if(eq(NEXT_PTS,NOPTS),max(1,${endTick}-PTS),NEXT_PTS-PTS)'`);
  }
  args.push("-c:a", "copy", "-movie_timescale", String(movieTimescale), "-movflags", "+faststart", "-f", "mp4", output);
  await new Promise((done, reject) => {
    const ffmpeg = spawn("ffmpeg", args, { cwd: directory, stdio: ["ignore", "ignore", "inherit"] });
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code, signal) => {
      if (code === 0) done();
      else reject(new Error(`FFmpeg failed (${signal ?? `exit ${code}`}).`));
    });
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    video: { type: "string" }, overlay: { type: "string" }, output: { type: "string" },
    crf: { type: "string", default: "18" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values.video || !values.overlay || !values.output) throw new Error(usage);
  if (!/^\d+$/.test(values.crf) || Number(values.crf) > 51) {
    throw new Error("--crf must be an integer from 0 to 51.");
  }

  const [video, overlay, output] = [values.video, values.overlay, values.output].map((path) => resolve(path));
  const existing = await lstat(output).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) throw new Error(`Output already exists: ${output}`);

  const [metadata, html] = await Promise.all([probeVideo(video), readFile(overlay, "utf8")]);
  const directory = await mkdtemp(join(dirname(output), ".burn-in-"));
  try {
    const ticks = await renderOverlay(overlay, html, metadata, directory);
    const staged = join(directory, "output.mp4");
    await composite(video, metadata, ticks, Number(values.crf), directory, staged);
    await link(staged, output).catch((error) => {
      if (error.code === "EEXIST") throw new Error(`Output already exists: ${output}`);
      throw error;
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`Video overlay burn-in: ${error.message}`);
  process.exitCode = 1;
});
