#!/usr/bin/env node

import { execFile, spawn } from "node:child_process";
import { access, link, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve, win32 } from "node:path";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const rate = 48000;
const usage = "Usage: node mix.mjs --video <picture.mp4> --background <track> [--audio-manifest <audio-list.json>] --out <video.mp4>";

async function videoEnd(video) {
  const { stdout } = await exec("ffprobe", [
    "-v", "error", "-select_streams", "V:0", "-show_entries",
    "stream=start_time,duration:format=start_time,duration", "-of", "json", video,
  ]);
  const { streams, format } = JSON.parse(stdout);
  const stream = streams[0];
  if (!stream) throw new Error("The source has no picture stream.");
  const origin = Number(format.start_time) || 0;
  const end = (Number(stream.start_time) || 0) - origin + Number(stream.duration ?? format.duration);
  if (!Number.isFinite(end) || end <= 0) throw new Error("Could not determine the picture duration.");
  return end;
}

async function readTracks(manifest, duration) {
  const tracks = JSON.parse(await readFile(manifest, "utf8"));
  if (!Array.isArray(tracks)) throw new Error("The audio manifest must be a JSON array.");
  return Promise.all(tracks.map(async (track, index) => {
    const { src, start, end, offset = 0, volume = 1 } = track ?? {};
    if (typeof src !== "string" || !src.trim() || src !== src.trim() || isAbsolute(src) || win32.isAbsolute(src) ||
        /^[a-z][\w+.-]*:/i.test(src) || /[\\\0]/.test(src)) {
      throw new Error(`Audio manifest entry ${index + 1}: expected a relative src path.`);
    }
    if (![start, end, offset, volume].every((value) => Number.isFinite(value) && value >= 0) ||
        start >= end || end > duration + 0.0005 || volume > 1) {
      throw new Error(`Audio manifest entry ${index + 1}: invalid timing or volume.`);
    }
    const path = resolve(dirname(manifest), src);
    await access(path);
    return { path, start, end, offset, volume };
  }));
}

async function mix(video, background, manifest, out) {
  const duration = await videoEnd(video);
  const tracks = manifest ? await readTracks(manifest, duration) : [];
  const length = Math.round(duration * rate);
  const stereo = `aresample=${rate},aformat=channel_layouts=stereo`;
  const filters = [`[1:a:0]${stereo},apad,atrim=end_sample=${length},asetpts=N/SR/TB[bed]`];
  const inputs = ["[bed]"];
  for (const { path, start, end, offset, volume } of tracks) {
    const i = inputs.length;
    const first = Math.round(offset * rate);
    const delay = Math.round(start * rate);
    const last = first + Math.round(end * rate) - delay;
    filters.push(`[${i + 1}:a:0]${stereo},atrim=start_sample=${first}:end_sample=${last},asetpts=N/SR/TB,volume=${volume},adelay=${delay}S:all=1[dub${i}]`);
    inputs.push(`[dub${i}]`);
  }
  filters.push(`${inputs.join("")}amix=inputs=${inputs.length}:duration=first:normalize=0[mix]`);

  await mkdir(dirname(out), { recursive: true });
  const scratch = await mkdtemp(join(dirname(out), ".dub-"));
  const temporary = join(scratch, "mix.mp4");
  try {
    const command = spawn("ffmpeg", [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-copyts", "-start_at_zero",
      "-i", video, "-i", background, ...tracks.flatMap(({ path }) => ["-i", path]),
      "-filter_complex", filters.join(";"), "-map", "0:V:0", "-map", "[mix]",
      "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", temporary,
    ], { stdio: ["ignore", "ignore", "inherit"] });
    await new Promise((done, fail) => {
      command.once("error", fail);
      command.once("close", (code, signal) => code === 0 ? done() : fail(new Error(`FFmpeg exited with ${code ?? signal}.`)));
    });
    await link(temporary, out);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    video: { type: "string" }, background: { type: "string" }, "audio-manifest": { type: "string" },
    out: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) return console.log(usage);
  if (!values.video || !values.background || !values.out || extname(values.out).toLowerCase() !== ".mp4") {
    throw new Error(usage);
  }
  await mix(resolve(values.video), resolve(values.background), values["audio-manifest"], resolve(values.out));
  console.log(`Wrote ${values.out}`);
}

main().catch((error) => {
  console.error(`Video mix: ${error.message}`);
  process.exitCode = 1;
});
