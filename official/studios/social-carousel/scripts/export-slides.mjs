#!/usr/bin/env node
/**
 * Style-agnostic TSX/Tailwind & HTML typography/layout auditor,
 * optional self-contained HTML builder, and fallback PNG/MP4 exporter.
 *
 * Usage:
 *   node export-slides.mjs --slides <dir-or-file> [--mode check|html|export] [--out <dir>]
 *     [--check] [--strict] [--video] [--fps 30] [--storyboard <yaml>]
 *     [--only id1,id2] [--page id1,id2] [--width <px> --height <px>]
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const CODE_EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.json'];
const MIME = {
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

function parseArgs(argv) {
  const args = {
    slides: '',
    out: '',
    mode: 'check',
    check: false,
    strict: false,
    video: false,
    fps: 30,
    storyboard: '',
    only: null,
    width: 0,
    height: 0,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--slides') args.slides = argv[++i] || '';
    else if (a === '--out') args.out = argv[++i] || '';
    else if (a === '--mode') args.mode = (argv[++i] || 'check').toLowerCase();
    else if (a === '--check') args.check = true;
    else if (a === '--strict') args.strict = true;
    else if (a === '--video') args.video = true;
    else if (a === '--fps') args.fps = Number(argv[++i] || 30);
    else if (a === '--storyboard') args.storyboard = argv[++i] || '';
    else if (a === '--only' || a === '--page') {
      const items = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!args.only) args.only = new Set();
      for (const item of items) args.only.add(item);
    } else if (a === '--width') args.width = Number(argv[++i] || 0);
    else if (a === '--height') args.height = Number(argv[++i] || 0);
    else if (a === '-h' || a === '--help') {
      console.log(
        'Usage: node export-slides.mjs --slides <dir-or-file> [--mode check|html|export] [--out <dir>] [--check] [--strict] [--video] [--fps 30] [--storyboard <yaml>] [--only id1,id2] [--width <px> --height <px>]',
      );
      process.exit(0);
    }
  }
  if (!args.slides) throw new Error('Missing required --slides argument.');
  if (args.mode !== 'html' && args.mode !== 'export' && args.mode !== 'check') {
    throw new Error(`Invalid --mode "${args.mode}". Use "html", "check", or "export".`);
  }
  if (args.mode !== 'check' && !args.out) {
    throw new Error(`Missing required --out argument for --mode ${args.mode}.`);
  }
  if (args.mode === 'check') args.check = true;
  return args;
}

function matchesOnly(onlySet, file, idx) {
  if (!onlySet) return true;
  const baseName = path.basename(file);
  const stem = path.basename(file, path.extname(file));
  const pageNum = String(idx + 1);
  const padded = pageNum.padStart(2, '0');
  return onlySet.has(stem) || onlySet.has(baseName) || onlySet.has(pageNum) || onlySet.has(padded) || onlySet.has(`p${pageNum}`) || onlySet.has(`P${pageNum}`);
}

function findChrome() {
  const candidates = [];
  if (process.env.CHROME_BIN) candidates.push(process.env.CHROME_BIN);
  if (process.env.CHROME) candidates.push(process.env.CHROME);
  candidates.push(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  );

  const pwDirs = [
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ];
  for (const dir of pwDirs) {
    if (!fs.existsSync(dir)) continue;
    const entries = fs.readdirSync(dir).filter((d) => d.startsWith('chromium')).sort().reverse();
    for (const entry of entries) {
      const base = path.join(dir, entry);
      for (const rel of [
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
        'chrome-headless-shell-mac-arm64/chrome-headless-shell',
        'chrome-headless-shell-linux64/chrome-headless-shell',
        'chrome-linux/chrome',
      ]) {
        candidates.push(path.join(base, rel));
      }
    }
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new Error('No Chrome/Chromium found. Set CHROME_BIN or install Chrome/Playwright Chromium.');
}

function buildSearchRoots(entryFile) {
  const roots = new Set();
  const addParents = (start) => {
    let cur = path.resolve(start);
    for (let i = 0; i < 8; i++) {
      roots.add(cur);
      for (const sub of ['cli', 'web', 'runner']) {
        const cand = path.join(cur, sub);
        if (fs.existsSync(path.join(cand, 'node_modules'))) roots.add(cand);
      }
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  };
  addParents(path.dirname(entryFile));
  addParents(process.cwd());
  if (process.env.NODE_PATH) {
    for (const p of process.env.NODE_PATH.split(path.delimiter)) {
      if (p) roots.add(p);
    }
  }
  return Array.from(roots);
}

function resolvePackage(pkgName, searchRoots) {
  for (const root of searchRoots) {
    if (!root || !fs.existsSync(root)) continue;
    try {
      const req = createRequire(path.join(root, 'package.json'));
      return req(pkgName);
    } catch {
      // keep searching
    }
  }
  throw new Error(`Cannot resolve "${pkgName}". Install react, react-dom, and sucrase or pass NODE_PATH.`);
}

function resolvePackageOptional(pkgName, searchRoots) {
  for (const root of searchRoots) {
    if (!root || !fs.existsSync(root)) continue;
    try {
      const req = createRequire(path.join(root, 'package.json'));
      return req(pkgName);
    } catch {
      // keep searching
    }
  }
  return null;
}

function resolvePackageFileOptional(pkgName, searchRoots) {
  for (const root of searchRoots) {
    if (!root || !fs.existsSync(root)) continue;
    try {
      const req = createRequire(path.join(root, 'package.json'));
      return req.resolve(pkgName);
    } catch {
      // keep searching
    }
  }
  return null;
}

let cachedTailwindIndexCss = null;
let warnedMissingTailwind = false;

async function compileTailwindCss(markup, cssFiles, baseDir, selfContained, roots) {
  const rawChunks = cssFiles.map((file) =>
    inlineCssUrls(fs.readFileSync(file, 'utf8'), path.dirname(file), selfContained),
  );
  const classes = [...markup.matchAll(/\bclass=(["'])([^"']*)\1/g)]
    .flatMap((m) => m[2].split(/\s+/))
    .filter(Boolean);
  const hasTwImport = cssFiles.some((file) => /@import\s+['"]tailwindcss/.test(fs.readFileSync(file, 'utf8')));

  if (!hasTwImport && cssFiles.length > 0 && classes.length === 0) {
    return rawChunks.join('\n');
  }

  const tw = resolvePackageOptional('tailwindcss', roots);
  const twCssPath = tw ? resolvePackageFileOptional('tailwindcss/index.css', roots) : null;
  if (!tw?.compile || !twCssPath) {
    if ((classes.length > 0 || hasTwImport) && !warnedMissingTailwind) {
      warnedMissingTailwind = true;
      console.error('[WARN] tailwindcss package not found; Tailwind utility classes were not compiled.');
    }
    return rawChunks.join('\n');
  }

  if (cachedTailwindIndexCss === null) {
    cachedTailwindIndexCss = fs.readFileSync(twCssPath, 'utf8');
  }

  const loadStylesheet = async (id, from) => {
    if (id === 'tailwindcss' || id.startsWith('tailwindcss/')) {
      return { path: 'tailwindcss/index.css', base: '/', content: cachedTailwindIndexCss };
    }
    const clean = id.split(/[?#]/)[0];
    const at = path.isAbsolute(clean) ? clean : path.resolve(from, clean);
    return {
      path: at,
      base: path.dirname(at),
      content: inlineCssUrls(fs.readFileSync(at, 'utf8'), path.dirname(at), selfContained),
    };
  };

  try {
    const imports = cssFiles.map((file) => `@import ${JSON.stringify(file)};`);
    if (!hasTwImport) imports.unshift('@import "tailwindcss";');
    const compiler = await tw.compile(imports.join('\n'), { base: baseDir, loadStylesheet });
    return compiler.build(classes);
  } catch {
    try {
      const compiler = await tw.compile('@import "tailwindcss";', { base: baseDir, loadStylesheet });
      return `${compiler.build(classes)}\n${rawChunks.join('\n')}`;
    } catch {
      return rawChunks.join('\n');
    }
  }
}

function resolveLocalModule(id, fromFile) {
  const base = path.resolve(path.dirname(fromFile), id);
  const candidates = path.extname(base)
    ? [base]
    : [...CODE_EXTS.map((ext) => base + ext), ...CODE_EXTS.map((ext) => path.join(base, `index${ext}`))];
  const hit = candidates.find((c) => fs.statSync(c, { throwIfNoEntry: false })?.isFile());
  if (!hit) throw new Error(`Module not found: "${id}" imported from ${fromFile}`);
  return hit;
}

function toDataUrl(absPath) {
  const ext = path.extname(absPath).toLowerCase();
  const mime = MIME[ext];
  if (!mime || !fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) return null;
  const b64 = fs.readFileSync(absPath).toString('base64');
  return `data:${mime};base64,${b64}`;
}

function inlineCssUrls(css, baseDir, useDataUrls) {
  return css.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g, (full, _quote, raw) => {
    if (/^(?:data:|https?:|file:|blob:|#|\/)/i.test(raw)) return full;
    const clean = raw.split(/[?#]/)[0];
    const abs = path.resolve(baseDir, clean);
    if (!fs.existsSync(abs)) return full;
    if (useDataUrls) {
      const dataUrl = toDataUrl(abs);
      if (dataUrl) return `url(${JSON.stringify(dataUrl)})`;
    }
    return `url(${JSON.stringify(pathToFileURL(abs).href)})`;
  });
}

function inlineHtmlAssets(html, baseDir) {
  let out = html.replace(
    /<link\b[^>]*\brel=["']stylesheet["'][^>]*\bhref=(["'])([^"']+)\1[^>]*\/?>/gi,
    (match, _q, href) => {
      if (/^(?:data:|https?:|blob:|\/\/)/i.test(href)) return match;
      const clean = href.split(/[?#]/)[0];
      const abs = path.resolve(baseDir, clean);
      if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) return match;
      const css = inlineCssUrls(fs.readFileSync(abs, 'utf8'), path.dirname(abs), true);
      return `<style>${css}</style>`;
    },
  );
  out = out.replace(/(<img\b[^>]*\bsrc=)(["'])([^"']+)\2/gi, (match, prefix, quote, src) => {
    if (/^(?:data:|https?:|blob:|\/\/)/i.test(src)) return match;
    const clean = src.split(/[?#]/)[0];
    const abs = path.resolve(baseDir, clean);
    const dataUrl = toDataUrl(abs);
    return dataUrl ? `${prefix}${quote}${dataUrl}${quote}` : match;
  });
  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, open, css, close) => {
    return `${open}${inlineCssUrls(css, baseDir, true)}${close}`;
  });
  out = out.replace(/(\bstyle=)(["'])([^"']*url\([^"']+)\2/gi, (_m, prefix, quote, val) => {
    const inlined = inlineCssUrls(val, baseDir, true).replace(/"/g, quote === '"' ? '&quot;' : '"');
    return `${prefix}${quote}${inlined}${quote}`;
  });
  return out;
}

async function compileTsxToHtml(entryFile, fallbackW, fallbackH, selfContained) {
  const roots = buildSearchRoots(entryFile);
  const React = resolvePackage('react', roots);
  const JSX = resolvePackage('react/jsx-runtime', roots);
  const { renderToStaticMarkup } = resolvePackage('react-dom/server', roots);
  const { transform } = resolvePackage('sucrase', roots);

  const cssFiles = [];
  const seenCss = new Set();
  const moduleCache = new Map();

  function loadModule(file) {
    if (moduleCache.has(file)) return moduleCache.get(file).exports;
    if (file.endsWith('.css')) {
      if (!seenCss.has(file)) {
        seenCss.add(file);
        cssFiles.push(file);
      }
      return {};
    }
    if (file.endsWith('.json')) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      moduleCache.set(file, { exports: parsed });
      return parsed;
    }
    const source = fs.readFileSync(file, 'utf8');
    const { code } = transform(source, {
      transforms: ['typescript', 'jsx', 'imports'],
      jsxRuntime: 'automatic',
      production: true,
      filePath: file,
    });
    const mod = { exports: {} };
    moduleCache.set(file, mod);
    const localRequire = (id) => {
      if (id === 'react') return React;
      if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return JSX;
      if (id.startsWith('.') || path.isAbsolute(id)) return loadModule(resolveLocalModule(id, file));
      return resolvePackage(id, roots);
    };
    const fn = vm.runInThisContext(`(function(module, exports, require) {\n${code}\n})`, { filename: file });
    fn(mod, mod.exports, localRequire);
    return mod.exports;
  }

  const entryMod = loadModule(entryFile);
  const Component = entryMod.default;
  if (typeof Component !== 'function') {
    throw new Error(`${entryFile}: expected a default React component export.`);
  }
  const rawMarkup = renderToStaticMarkup(React.createElement(Component));
  const markup = selfContained ? inlineHtmlAssets(rawMarkup, path.dirname(entryFile)) : rawMarkup;
  const compiledCss = (await compileTailwindCss(rawMarkup, cssFiles, path.dirname(entryFile), selfContained, roots)).replace(/<\/style/gi, '<\\/style');
  const canvas = entryMod.previewCanvas || {};
  const width = fallbackW || Number(canvas.width) || 1080;
  const height = fallbackH || Number(canvas.height) || 1440;
  const baseTag = selfContained ? '' : `\n<base href="${pathToFileURL(path.dirname(entryFile) + path.sep).href}">`;
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${width}, initial-scale=1">
<meta name="wildcrane-preview-canvas" content="${width}x${height}">${baseTag}
<style>${compiledCss}</style>
</head>
<body style="margin:0;padding:0;">${markup}</body>
</html>`;
  return { html, width, height };
}

function readHtmlCanvas(htmlFile, fallbackW, fallbackH) {
  const raw = fs.readFileSync(htmlFile, 'utf8');
  const m = raw.match(/<meta\s+[^>]*name=["']wildcrane-preview-canvas["'][^>]*content=["'](\d+)\s*x\s*(\d+)["']/i);
  const width = fallbackW || (m ? Number(m[1]) : 1080);
  const height = fallbackH || (m ? Number(m[2]) : 1440);
  return { raw, width, height };
}

function ensurePreviewCanvasMeta(html, width, height) {
  if (/name=["']wildcrane-preview-canvas["']/i.test(html)) return html;
  const meta = `<meta name="wildcrane-preview-canvas" content="${width}x${height}">`;
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${meta}\n</head>`);
  return html;
}

function collectSlides(target) {
  const stat = fs.statSync(target);
  if (stat.isFile()) return [target];
  return fs
    .readdirSync(target)
    .filter((f) => /\.(?:tsx|html?)$/i.test(f) && !f.startsWith('_'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((f) => path.join(target, f));
}

async function launchBrowser(chromeBin) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'carousel-export-'));
  const profile = path.join(tempRoot, 'chrome-profile');
  fs.mkdirSync(profile, { recursive: true });

  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--allow-file-access-from-files',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; !fs.existsSync(portFile) || !fs.readFileSync(portFile, 'utf8').includes('\n'); i++) {
    if (i > 120) throw new Error('Timed out waiting for Chrome DevTools port.');
    await new Promise((r) => setTimeout(r, 100));
  }
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) throw new Error('No Chrome page target found.');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of [...listeners.get(msg.method)]) fn(msg.params);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const onceEvent = (method, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.get(method)?.delete(handler);
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        listeners.get(method)?.delete(handler);
        resolve(params);
      };
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(handler);
    });

  await send('Page.enable');
  await send('Runtime.enable');

  const close = async () => {
    try { ws.close(); } catch {}
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  };

  return { send, onceEvent, close, tempRoot };
}

async function navigateAndSettle(browser, htmlFile, width, height, seq) {
  await browser.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const loaded = browser.onceEvent('Page.loadEventFired');
  await browser.send('Page.navigate', { url: `${pathToFileURL(htmlFile).href}?still=1&seq=${seq}` });
  await loaded;
  await browser.send('Runtime.evaluate', {
    expression: `(async () => {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      await Promise.all([...document.images].map((img) => img.complete ? Promise.resolve() : new Promise((r) => { img.onload = r; img.onerror = r; })));
      if (window.__WARM_META && typeof window.seek === 'function') {
        window.seek(Number(window.__WARM_META.stillAt) || 0);
      }
    })()`,
    awaitPromise: true,
  });
}

async function auditLoadedSlide(browser, width, height) {
  const res = await browser.send('Runtime.evaluate', {
    expression: `((W, H) => {
      const issues = [];
      const MAX_ISSUES = 24;
      const push = (item) => { if (issues.length < MAX_ISSUES) issues.push(item); };
      const clipText = (s, n = 36) => {
        const clean = String(s || '').replace(/\\s+/g, ' ').trim();
        return clean.length > n ? clean.slice(0, n) + '…' : clean;
      };
      const isVisible = (el) => {
        if (!el || el.nodeType !== 1) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };

      const bodyText = (document.body?.innerText || '').trim();
      const mediaCount = document.querySelectorAll('img, svg, canvas, video').length;
      if (!bodyText && mediaCount === 0) {
        push({ type: 'empty-slide', severity: 'error', detail: '页面无可见文本或图像元素' });
      }

      // 1. Images: broken or aspect-ratio distortion
      for (const img of document.querySelectorAll('img')) {
        const src = img.getAttribute('src') || '';
        const shortSrc = src.startsWith('data:') ? 'data-url-image' : src;
        if (!img.complete || img.naturalWidth === 0) {
          push({ type: 'broken-image', severity: 'error', detail: '图片加载失败', src: shortSrc });
          continue;
        }
        const r = img.getBoundingClientRect();
        if (r.width > 10 && r.height > 10) {
          const fit = getComputedStyle(img).objectFit;
          if (!fit || fit === 'fill') {
            const nat = img.naturalWidth / img.naturalHeight;
            const ren = r.width / r.height;
            const ratio = Math.max(nat / ren, ren / nat);
            if (ratio > 1.15) {
              push({
                type: 'image-distortion',
                severity: 'warning',
                detail: '图片可能被拉伸变形（未设置 object-fit: cover/contain）',
                src: shortSrc,
                ratioDiff: Number(ratio.toFixed(2)),
              });
            }
          }
        }
      }

      // 2. Document-level canvas overflow
      const docEl = document.documentElement;
      if (docEl.scrollWidth > W + 2 || docEl.scrollHeight > H + 2) {
        push({
          type: 'canvas-overflow',
          severity: 'error',
          detail: '页面内容超出画布尺寸',
          scroll: { width: Math.round(docEl.scrollWidth), height: Math.round(docEl.scrollHeight) },
          canvas: { width: W, height: H },
        });
      }

      // Helper: effective clipping bounds from canvas and overflow-clipping ancestors
      const getClipBounds = (el) => {
        let left = 0, top = 0, right = W, bottom = H;
        let cur = el.parentElement;
        while (cur && cur !== document.documentElement) {
          const st = getComputedStyle(cur);
          const cr = cur.getBoundingClientRect();
          if (/(hidden|clip|scroll|auto)/.test(st.overflowX)) {
            left = Math.max(left, cr.left);
            right = Math.min(right, cr.right);
          }
          if (/(hidden|clip|scroll|auto)/.test(st.overflowY)) {
            top = Math.max(top, cr.top);
            bottom = Math.min(bottom, cr.bottom);
          }
          cur = cur.parentElement;
        }
        return { left, top, right, bottom };
      };

      const BLOCK_DISPLAY = /^(block|flex|grid|list-item|table|table-row|table-cell|flow-root)$/;
      const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'CANVAS', 'IMG', 'VIDEO', 'AUDIO', 'IFRAME']);
      const leafBlocks = [];
      for (const el of document.body.querySelectorAll('*')) {
        if (SKIP_TAGS.has(el.tagName) || el.closest('svg')) continue;
        if (!isVisible(el)) continue;
        const st = getComputedStyle(el);
        if (!BLOCK_DISPLAY.test(st.display)) continue;
        if (!(el.textContent || '').trim()) continue;
        let hasChildTextBlock = false;
        for (const child of el.querySelectorAll('*')) {
          if (SKIP_TAGS.has(child.tagName) || child.closest('svg')) continue;
          const cst = getComputedStyle(child);
          if (BLOCK_DISPLAY.test(cst.display) && (child.textContent || '').trim() && isVisible(child)) {
            hasChildTextBlock = true;
            break;
          }
        }
        if (!hasChildTextBlock) leafBlocks.push(el);
      }

      const PUNCT_RE = /[\\s，。、；：！？「」『』《》【】（）“”‘’—…·.,;:!?()[\\]{}"'<>\\\\/|~\`]/g;
      const LEAD_PUNCT_RE = /^[，。、；：！？）》】」』”’.,;:!?)\\]}%‰]/;
      const textBoxes = [];
      const range = document.createRange();

      for (const block of leafBlocks) {
        const clip = getClipBounds(block);
        // Split inline nodes into segments by explicit <br>
        const segments = [[]];
        const walk = (node) => {
          if (node.nodeType === 3) {
            if (node.nodeValue) segments[segments.length - 1].push(node);
            return;
          }
          if (node.nodeType !== 1) return;
          if (SKIP_TAGS.has(node.tagName)) return;
          if (node.tagName === 'BR') {
            segments.push([]);
            return;
          }
          const st = getComputedStyle(node);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return;
          for (const child of node.childNodes) walk(child);
        };
        walk(block);

        let blockMinL = Infinity, blockMinT = Infinity, blockMaxR = -Infinity, blockMaxB = -Infinity;
        let overflowEdge = null;
        let maxOverflowPx = 0;

        for (const segNodes of segments) {
          const lines = [];
          let pendingSpace = false;

          for (const textNode of segNodes) {
            const val = textNode.nodeValue || '';
            for (let i = 0; i < val.length; ) {
              const cp = val.codePointAt(i);
              const step = cp > 0xffff ? 2 : 1;
              const ch = val.slice(i, i + step);
              i += step;
              if (/\\s/.test(ch)) {
                pendingSpace = true;
                continue;
              }
              range.setStart(textNode, i - step);
              range.setEnd(textNode, i);
              const r = range.getBoundingClientRect();
              if (r.width === 0 && r.height === 0) continue;

              if (r.left < blockMinL) blockMinL = r.left;
              if (r.top < blockMinT) blockMinT = r.top;
              if (r.right > blockMaxR) blockMaxR = r.right;
              if (r.bottom > blockMaxB) blockMaxB = r.bottom;

              const overL = clip.left - r.left;
              const overR = r.right - clip.right;
              const overT = clip.top - r.top;
              const overB = r.bottom - clip.bottom;
              const localMax = Math.max(overL, overR, overT, overB);
              if (localMax > 2 && localMax > maxOverflowPx) {
                maxOverflowPx = localMax;
                overflowEdge = overB === localMax ? 'bottom' : overR === localMax ? 'right' : overL === localMax ? 'left' : 'top';
              }

              const midY = (r.top + r.bottom) / 2;
              const cur = lines[lines.length - 1];
              const sameLine = cur && Math.abs(midY - cur.midY) <= Math.max(6, Math.min(r.height, cur.height) * 0.55);
              if (!sameLine) {
                lines.push({
                  midY,
                  height: r.height,
                  chars: [{ ch, hadSpaceBefore: pendingSpace }],
                  text: ch,
                });
              } else {
                cur.chars.push({ ch, hadSpaceBefore: pendingSpace });
                cur.text += (pendingSpace && /[A-Za-z0-9]/.test(ch) && /[A-Za-z0-9]$/.test(cur.text) ? ' ' : '') + ch;
              }
              pendingSpace = false;
            }
          }

          if (lines.length < 2) continue;

          // 3a. Orphan / widow single-char last line
          const lastLine = lines[lines.length - 1];
          const core = lastLine.text.replace(PUNCT_RE, '');
          const coreLen = Array.from(core).length;
          if (coreLen === 0) {
            push({
              type: 'orphan-line',
              severity: 'warning',
              detail: '末行仅剩标点',
              line: lastLine.text,
              context: clipText(block.textContent),
            });
          } else if (coreLen === 1) {
            push({
              type: 'orphan-line',
              severity: 'warning',
              detail: '末行仅剩 1 字（孤字换行）',
              line: lastLine.text,
              context: clipText(block.textContent),
            });
          }

          // 3b. Leading forbidden punctuation on wrapped lines
          for (let k = 1; k < lines.length; k++) {
            if (LEAD_PUNCT_RE.test(lines[k].text)) {
              push({
                type: 'leading-punctuation',
                severity: 'warning',
                detail: '行首出现禁则标点',
                lineIndex: k + 1,
                line: clipText(lines[k].text, 18),
                context: clipText(block.textContent),
              });
            }
          }

          // 3c. Broken English word / number token across wrapped lines
          for (let k = 0; k < lines.length - 1; k++) {
            const aChars = lines[k].chars;
            const bChars = lines[k + 1].chars;
            const prev = aChars[aChars.length - 1];
            const next = bChars[0];
            if (!prev || !next || next.hadSpaceBefore) continue;
            const midAlnum = /[A-Za-z0-9]/.test(prev.ch) && /[A-Za-z0-9]/.test(next.ch);
            const hyphenStub =
              (/[A-Za-z0-9]/.test(prev.ch) && /^[-_./]$/.test(next.ch)) ||
              (/^[-_./]$/.test(prev.ch) && /[A-Za-z0-9]/.test(next.ch));
            if (midAlnum || hyphenStub) {
              const tail = (lines[k].text.match(/[A-Za-z0-9._/-]+$/) || [''])[0];
              const head = (lines[k + 1].text.match(/^[A-Za-z0-9._/-]+/) || [''])[0];
              if (midAlnum || tail.length <= 2 || head.length <= 2) {
                push({
                  type: 'broken-word',
                  severity: 'warning',
                  detail: '英文/数字词在行尾被截断',
                  lineIndex: k + 1,
                  token: tail + '|' + head,
                  context: clipText(block.textContent),
                });
              }
            }
          }
        }

        if (overflowEdge) {
          push({
            type: 'text-overflow',
            severity: 'error',
            detail: '文字超出画布或被容器裁切',
            edge: overflowEdge,
            overflowPx: Math.round(maxOverflowPx),
            context: clipText(block.textContent),
          });
        }

        if (blockMaxR > blockMinL && blockMaxB > blockMinT) {
          textBoxes.push({
            el: block,
            left: blockMinL,
            top: blockMinT,
            right: blockMaxR,
            bottom: blockMaxB,
            snippet: clipText(block.textContent, 24),
          });
        }
      }

      // 4. Overlap between distinct leaf text blocks (e.g., absolute footer colliding with body)
      for (let i = 0; i < textBoxes.length; i++) {
        for (let j = i + 1; j < textBoxes.length; j++) {
          const a = textBoxes[i];
          const b = textBoxes[j];
          if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
          const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ix > 6 && iy > 6) {
            push({
              type: 'text-overlap',
              severity: 'warning',
              detail: '两段文字发生视觉重叠',
              a: a.snippet,
              b: b.snippet,
              overlapPx: { x: Math.round(ix), y: Math.round(iy) },
            });
          }
        }
      }

      return issues;
    })(${width}, ${height})`,
    returnByValue: true,
  });
  return res?.result?.value || [];
}

function writeStoryboard(storyboardPath, outDir, slideFiles, mode) {
  const sbDir = path.dirname(storyboardPath);
  const lines = [];
  for (let i = 0; i < slideFiles.length; i++) {
    const stem = path.basename(slideFiles[i], path.extname(slideFiles[i]));
    let assetPath = null;
    let isLoopVideo = false;

    if (mode === 'check') {
      if (fs.existsSync(slideFiles[i])) assetPath = slideFiles[i];
    } else if (mode === 'html') {
      const htmlPath = path.join(outDir, `${stem}.html`);
      if (fs.existsSync(htmlPath)) assetPath = htmlPath;
    } else {
      const mp4Path = path.join(outDir, `${stem}.mp4`);
      const pngPath = path.join(outDir, `${stem}.png`);
      if (fs.existsSync(mp4Path)) {
        assetPath = mp4Path;
        isLoopVideo = true;
      } else if (fs.existsSync(pngPath)) {
        assetPath = pngPath;
      }
    }
    if (!assetPath) continue;
    const rel = path.relative(sbDir, assetPath).replace(/\\/g, '/');
    lines.push(`- src: ${rel}`);
    lines.push(`  label: ${JSON.stringify(`P${i + 1} ${stem}`)}`);
    if (isLoopVideo) lines.push('  loop: true');
  }
  fs.mkdirSync(sbDir, { recursive: true });
  fs.writeFileSync(storyboardPath, lines.join('\n') + '\n', 'utf8');
}

async function encodeLoopMp4(browser, mp4Path, width, height, loopSec, fps) {
  const ff = spawn(
    'ffmpeg',
    [
      '-v', 'error',
      '-y',
      '-f', 'image2pipe',
      '-framerate', String(fps),
      '-i', '-',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-crf', '18',
      '-movflags', '+faststart',
      mp4Path,
    ],
    { stdio: ['pipe', 'inherit', 'inherit'] },
  );

  const totalFrames = Math.round(loopSec * fps);
  for (let f = 0; f < totalFrames; f++) {
    await browser.send('Runtime.evaluate', { expression: `window.seek && window.seek(${f / fps})` });
    const shot = await browser.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: 0, y: 0, width, height, scale: 1 },
    });
    const buf = Buffer.from(shot.data, 'base64');
    if (!ff.stdin.write(buf)) {
      await new Promise((r) => ff.stdin.once('drain', r));
    }
  }
  ff.stdin.end();
  const code = await new Promise((r) => ff.on('close', r));
  if (code !== 0) throw new Error(`ffmpeg exited with code ${code} for ${mp4Path}`);
}

function buildReport(mode, results, storyboardPath) {
  let errors = 0;
  let warnings = 0;
  for (const s of results) {
    for (const issue of s.issues) {
      if (issue.severity === 'error') errors++;
      else warnings++;
    }
  }
  const report = {
    ok: errors === 0 && warnings === 0,
    mode,
    checked: results.length,
    errors,
    warnings,
    slides: results,
  };
  if (storyboardPath) report.storyboard = storyboardPath;
  return report;
}

async function main() {
  const args = parseArgs(process.argv);
  const slidesPath = path.resolve(args.slides);
  const outDir = args.out ? path.resolve(args.out) : '';
  const slideFiles = collectSlides(slidesPath);
  if (slideFiles.length === 0) {
    throw new Error(`No .tsx or .html slide files found in ${slidesPath}`);
  }

  const log = args.check ? (...m) => console.error(...m) : (...m) => console.log(...m);
  if (outDir) fs.mkdirSync(outDir, { recursive: true });

  // Mode 1: html — optional self-contained HTML build + optional layout audit
  if (args.mode === 'html') {
    const built = [];
    for (let idx = 0; idx < slideFiles.length; idx++) {
      const file = slideFiles[idx];
      if (!matchesOnly(args.only, file, idx)) continue;
      const stem = path.basename(file, path.extname(file));

      let outHtml;
      let width;
      let height;
      if (/\.tsx$/i.test(file)) {
        const compiled = await compileTsxToHtml(file, args.width, args.height, true);
        outHtml = compiled.html;
        width = compiled.width;
        height = compiled.height;
      } else {
        const info = readHtmlCanvas(file, args.width, args.height);
        width = info.width;
        height = info.height;
        outHtml = inlineHtmlAssets(ensurePreviewCanvasMeta(info.raw, width, height), path.dirname(file));
      }
      const dest = path.join(outDir, `${stem}.html`);
      fs.writeFileSync(dest, outHtml, 'utf8');
      built.push({ id: stem, file: dest, width, height, seq: idx + 1 });
      if (!args.check) log(`[OK] ${stem} -> ${dest} (${width}x${height})`);
    }

    let sbPath = '';
    if (args.storyboard) {
      sbPath = path.resolve(args.storyboard);
      writeStoryboard(sbPath, outDir, slideFiles, 'html');
      if (!args.check) log(`[OK] ${sbPath}`);
    }

    if (!args.check) return;

    const browser = await launchBrowser(findChrome());
    const results = [];
    try {
      for (const item of built) {
        await navigateAndSettle(browser, item.file, item.width, item.height, item.seq);
        const issues = await auditLoadedSlide(browser, item.width, item.height);
        const hasErr = issues.some((i) => i.severity === 'error');
        results.push({
          id: item.id,
          width: item.width,
          height: item.height,
          output: path.relative(process.cwd(), item.file) || item.file,
          status: hasErr ? 'error' : issues.length > 0 ? 'warn' : 'ok',
          issues,
        });
      }
    } finally {
      await browser.close();
    }

    const report = buildReport('html', results, sbPath ? path.relative(process.cwd(), sbPath) || sbPath : '');
    console.log(JSON.stringify(report, null, 2));
    if (args.strict && report.errors > 0) process.exitCode = 1;
    return;
  }

  // Mode 2: check (default) — layout audit on TSX/HTML sources, optional storyboard pointing directly to sources
  if (args.mode === 'check') {
    const browser = await launchBrowser(findChrome());
    const results = [];
    try {
      for (let idx = 0; idx < slideFiles.length; idx++) {
        const file = slideFiles[idx];
        if (!matchesOnly(args.only, file, idx)) continue;
        const stem = path.basename(file, path.extname(file));
        let htmlFile = file;
        let width = args.width || 1080;
        let height = args.height || 1440;

        if (/\.tsx$/i.test(file)) {
          const compiled = await compileTsxToHtml(file, args.width, args.height, false);
          width = compiled.width;
          height = compiled.height;
          htmlFile = path.join(browser.tempRoot, `${stem}.html`);
          fs.writeFileSync(htmlFile, compiled.html, 'utf8');
        } else {
          const dims = readHtmlCanvas(file, args.width, args.height);
          width = dims.width;
          height = dims.height;
        }

        await navigateAndSettle(browser, htmlFile, width, height, idx + 1);
        const issues = await auditLoadedSlide(browser, width, height);
        const hasErr = issues.some((i) => i.severity === 'error');
        results.push({
          id: stem,
          width,
          height,
          status: hasErr ? 'error' : issues.length > 0 ? 'warn' : 'ok',
          issues,
        });
      }
    } finally {
      await browser.close();
    }

    let sbPath = '';
    if (args.storyboard) {
      sbPath = path.resolve(args.storyboard);
      writeStoryboard(sbPath, outDir, slideFiles, 'check');
    }

    const report = buildReport('check', results, sbPath ? path.relative(process.cwd(), sbPath) || sbPath : '');
    console.log(JSON.stringify(report, null, 2));
    if (args.strict && report.errors > 0) process.exitCode = 1;
    return;
  }

  // Mode 3: export — render PNG (and MP4 with --video), optionally audit in the same pass
  const browser = await launchBrowser(findChrome());
  let brokenCount = 0;
  const auditResults = [];

  try {
    for (let idx = 0; idx < slideFiles.length; idx++) {
      const file = slideFiles[idx];
      if (!matchesOnly(args.only, file, idx)) continue;
      const stem = path.basename(file, path.extname(file));

      let htmlFile = file;
      let width = args.width || 1080;
      let height = args.height || 1440;

      if (/\.tsx$/i.test(file)) {
        const compiled = await compileTsxToHtml(file, args.width, args.height, false);
        width = compiled.width;
        height = compiled.height;
        htmlFile = path.join(browser.tempRoot, `${stem}.html`);
        fs.writeFileSync(htmlFile, compiled.html, 'utf8');
      } else {
        const dims = readHtmlCanvas(file, args.width, args.height);
        width = dims.width;
        height = dims.height;
      }

      await navigateAndSettle(browser, htmlFile, width, height, idx + 1);

      let issues = [];
      if (args.check) {
        issues = await auditLoadedSlide(browser, width, height);
        brokenCount += issues.filter((i) => i.type === 'broken-image').length;
      } else {
        const brokenRes = await browser.send('Runtime.evaluate', {
          expression: `[...document.querySelectorAll('img')].filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.getAttribute('src'))`,
          returnByValue: true,
        });
        const broken = brokenRes?.result?.value || [];
        if (broken.length > 0) {
          brokenCount += broken.length;
          console.error(`[WARN] ${stem}: broken images -> ${broken.join(', ')}`);
        }
      }

      const shot = await browser.send('Page.captureScreenshot', {
        format: 'png',
        clip: { x: 0, y: 0, width, height, scale: 1 },
      });
      const outPng = path.join(outDir, `${stem}.png`);
      fs.writeFileSync(outPng, Buffer.from(shot.data, 'base64'));
      const outputs = [path.relative(process.cwd(), outPng) || outPng];
      if (!args.check) log(`[OK] ${stem} -> ${outPng} (${width}x${height})`);

      if (args.video) {
        const loopRes = await browser.send('Runtime.evaluate', {
          expression: `(() => {
            if (typeof window.seek !== 'function') return 0;
            if (window.__WARM_META && Number(window.__WARM_META.loop) > 0) return Number(window.__WARM_META.loop);
            const el = document.querySelector('[data-warm-loop]');
            return el ? Number(el.getAttribute('data-warm-loop')) || 0 : 0;
          })()`,
          returnByValue: true,
        });
        const loopSec = Number(loopRes?.result?.value || 0);
        if (loopSec > 0) {
          const outMp4 = path.join(outDir, `${stem}.mp4`);
          await encodeLoopMp4(browser, outMp4, width, height, loopSec, args.fps);
          outputs.push(path.relative(process.cwd(), outMp4) || outMp4);
          if (!args.check) log(`[OK] ${stem} -> ${outMp4} (${loopSec}s @ ${args.fps}fps)`);
        }
      }

      if (args.check) {
        const hasErr = issues.some((i) => i.severity === 'error');
        auditResults.push({
          id: stem,
          width,
          height,
          outputs,
          status: hasErr ? 'error' : issues.length > 0 ? 'warn' : 'ok',
          issues,
        });
      }
    }

    let sbPath = '';
    if (args.storyboard) {
      sbPath = path.resolve(args.storyboard);
      writeStoryboard(sbPath, outDir, slideFiles, 'export');
      if (!args.check) log(`[OK] ${sbPath}`);
    }

    if (args.check) {
      const report = buildReport('export', auditResults, sbPath ? path.relative(process.cwd(), sbPath) || sbPath : '');
      console.log(JSON.stringify(report, null, 2));
      if (args.strict && report.errors > 0) process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }

  if (brokenCount > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
