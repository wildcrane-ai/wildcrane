import { relative } from "node:path";

const time = "(?:[0-9]{2,}:)?[0-5][0-9]:[0-5][0-9][.,][0-9]{3}";
const timings = new RegExp(`^[ \\t]*(${time})[ \\t]+-->[ \\t]+(${time})(?:[ \\t].*)?$`);
const entities = { amp: "&", lt: "<", gt: ">", nbsp: "\u00a0", lrm: "\u200e", rlm: "\u200f" };

function milliseconds(timestamp) {
  const [clock, fraction] = timestamp.split(/[.,]/);
  const seconds = clock.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  return seconds * 1000 + Number(fraction);
}

function cueText(text) {
  return text
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:[biucv]|ruby|rt|lang|font)(?:[.\s][^<>]*)?>|<[\d:.]+>/gi, "")
    .replace(/&(amp|lt|gt|nbsp|lrm|rlm);/g, (_, name) => entities[name])
    .trim();
}

export function parseCues(source) {
  const cues = [];
  for (const block of source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim().split(/\n(?:[ \t]*\n)+/)) {
    const lines = block.split("\n");
    const first = lines[0].includes("-->") ? 0 : 1;
    const match = timings.exec(lines[first] ?? "");
    if (!match || (first && /^(?:WEBVTT|NOTE|STYLE|REGION)(?:[ \t]|$)/.test(lines[0]))) continue;
    const start_ms = milliseconds(match[1]);
    const end_ms = milliseconds(match[2]);
    const text = cueText(lines.slice(first + 1).join("\n"));
    if (Number.isSafeInteger(end_ms) && start_ms < end_ms && text) cues.push({ start_ms, end_ms, text });
  }
  return cues.sort((a, b) => a.start_ms - b.start_ms);
}

export function escapeHtml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function relativeHref(from, file) {
  const href = relative(from, file).split(/[\\/]/).map(encodeURIComponent).join("/");
  return escapeHtml(href.startsWith("../") ? href : `./${href}`);
}
