#!/usr/bin/env node

import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const usage = "Usage: node check-wrap.mjs --overlay <captions.html> --width <px> --height <px> --max-lines <n>";
const origin = "https://overlay.invalid";

async function checkWrap(overlay, width, height, limit) {
  const require = createRequire(import.meta.url);
  const local = require.resolve("playwright", { paths: [dirname(fileURLToPath(import.meta.url)), process.cwd()] });
  const { chromium } = require(local);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height } });
    const source = origin + pathToFileURL(resolve(overlay)).pathname;
    const failed = [];
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const document = request.isNavigationRequest() && url.href === source;
      const asset = url.origin === origin && ["stylesheet", "font"].includes(request.resourceType());
      if (!document && !asset) return route.abort();
      try {
        await route.fulfill({
          path: fileURLToPath(`file://${url.pathname}`),
          ...(document ? { headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self' data:",
          } } : {}),
        });
      } catch {
        failed.push(url.pathname);
        await route.abort();
      }
    });
    await page.goto(source);
    const result = await page.evaluate(async (limit) => {
      await document.fonts.ready;
      const cues = [...document.querySelectorAll(".cue[data-overlay-start]")];
      for (const cue of cues) cue.style.setProperty("display", "none", "important");
      const issues = [];
      for (const cue of cues) {
        cue.style.removeProperty("display");
        const range = document.createRange();
        range.selectNodeContents(cue);
        const rects = [...range.getClientRects()];
        const rect = cue.getBoundingClientRect();
        const lines = new Set(rects.map(({ top }) => top)).size;
        const overflow = rects.some(({ left, right }) => left < rect.left - 0.5 || right > rect.right + 0.5)
          || cue.scrollWidth > cue.clientWidth;
        if (!lines || lines > limit || overflow) {
          issues.push({ start: cue.dataset.overlayStart, lines, overflow, text: cue.innerText });
        }
        cue.style.setProperty("display", "none", "important");
      }
      return { total: cues.length, issues };
    }, limit);
    if (failed.length) throw new Error(`Could not load overlay assets: ${failed.join(", ")}`);
    if (!result.total) throw new Error("No timed caption cues found in the overlay.");
    return result;
  } finally {
    await browser.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    overlay: { type: "string" }, width: { type: "string" }, height: { type: "string" },
    "max-lines": { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) return console.log(usage);
  const sizes = [values.width, values.height, values["max-lines"]].map(Number);
  if (!values.overlay || sizes.some((n) => !Number.isSafeInteger(n) || n < 1)) throw new Error(usage);

  const { total, issues } = await checkWrap(values.overlay, ...sizes);
  for (const { start, lines, overflow, text } of issues) {
    console.log(`${start}s: ${lines} line(s)${overflow ? ", horizontal overflow" : ""} — ${JSON.stringify(text)}`);
  }
  console.log(`Checked ${total} cues, ${issues.length} issues.`);
  if (issues.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`Caption wrap check: ${error.message}`);
  process.exitCode = 1;
});
