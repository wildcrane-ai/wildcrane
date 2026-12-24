export const HTML_PREVIEW_CHANNEL = "wildcrane-html-preview";

// Keep the inline browser script independent of bundler-generated helpers.
export const htmlPreviewBridge = String.raw`<script>(function installHtmlPreviewBridge(channel) {
  if (parent === window) return;
  const style = document.documentElement.style;
  let hostOrigin;
  let session;
  let config;
  let restoreScroll;
  let restoreTouch;
  let wasFocused = false;
  let locked = false;
  let unlockedAt = -Infinity;
  let gesture = false;
  let lastTouch = -Infinity;
  let start = null;
  let height;
  let controls;
  let playback;
  let context = Object.freeze({
    locale: /^zh\b/i.test(document.documentElement.lang) ? "zh" : "en",
    mode: "card",
    sharedState: Object.freeze(document.currentScript?.hasAttribute("data-motion-preview") ? { "motion-aspect-ratio": "16:9" } : {}),
  });
  let contextKey;
  let stopMeasuring;
  let measurementKey;
  const FIXED_CANVAS_CSS =
    "html,body{margin:0;width:100%;height:100%;overflow:hidden;overscroll-behavior:none}" +
    "img{-webkit-user-drag:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}";
  let fixedCanvas = false;
  let fixedCanvasObserver;
  const hasFixedCanvasMeta = () => {
    const meta = document.head?.querySelector('meta[name="wildcrane-preview-canvas" i]');
    const size = meta && /^\s*(\d+)x(\d+)\s*$/.exec(meta.getAttribute("content") || "");
    return !!size && Number(size[1]) > 0 && Number(size[2]) > 0;
  };
  const syncFixedCanvas = () => {
    if (fixedCanvas) return true;
    if (!hasFixedCanvasMeta()) return false;
    fixedCanvas = true;
    fixedCanvasObserver?.disconnect();
    fixedCanvasObserver = undefined;
    if (document.head && !document.head.querySelector("style[data-wildcrane-fixed-canvas]")) {
      const el = document.createElement("style");
      el.setAttribute("data-wildcrane-fixed-canvas", "");
      el.textContent = FIXED_CANVAS_CSS;
      const firstStyle = document.head.querySelector("style");
      if (firstStyle?.textContent === "html{overflow-x:hidden;overscroll-behavior:contain}") firstStyle.after(el);
      else document.head.prepend(el);
    }
    if (restoreScroll) {
      restoreScroll();
      restoreScroll = undefined;
    }
    return true;
  };
  if (!syncFixedCanvas() && document.readyState === "loading") {
    if (document.head) {
      fixedCanvasObserver = new MutationObserver(() => { syncFixedCanvas(); });
      fixedCanvasObserver.observe(document.head, { childList: true });
    }
    addEventListener("DOMContentLoaded", () => {
      syncFixedCanvas();
      fixedCanvasObserver?.disconnect();
      fixedCanvasObserver = undefined;
    }, { once: true });
  }
  const measureHeight = (body, fluid) => {
    const restore = [];
    const override = (el, property, value) => {
      const prior = el.style.getPropertyValue(property);
      const priority = el.style.getPropertyPriority(property);
      restore.push(() => el.style.setProperty(property, prior, priority));
      el.style.setProperty(property, value, "important");
    };
    if (fluid) {
      // Remove viewport-height floors while measuring the content's natural layout.
      const elements = [document.documentElement, body, ...body.querySelectorAll("*")];
      const floors = elements.filter((el) => {
        if (!el.style || el.getBoundingClientRect().height < innerHeight - 1) return false;
        const min = getComputedStyle(el).minHeight;
        return min === "100%" || Math.abs(parseFloat(min) - innerHeight) < 1;
      });
      for (const el of floors) override(el, "min-height", "0px");
    }
    // Count margins that would otherwise collapse through the body.
    if (getComputedStyle(body).display === "block") override(body, "display", "flow-root");
    const rect = body.getBoundingClientRect();
    const css = getComputedStyle(body);
    let bottom = rect.bottom;
    if (body.scrollHeight > body.clientHeight) bottom = Math.max(bottom, rect.top + body.scrollHeight);
    if (!fluid && parseFloat(css.minHeight) >= innerHeight && body.scrollHeight <= body.clientHeight) {
      const range = document.createRange();
      range.selectNodeContents(body);
      bottom = range.getBoundingClientRect().bottom + (parseFloat(css.paddingBottom) || 0);
    }
    const next = Math.ceil(bottom + scrollY + (parseFloat(css.marginBottom) || 0));
    for (const reset of restore.reverse()) reset();
    return Math.max(1, next);
  };

  const measureBounds = (body, observe) => {
    const width = innerWidth, height = innerHeight;
    const root = document.documentElement;
    if (scrollX || scrollY || root.scrollWidth > width + 1 || root.scrollHeight > height + 1) return null;
    const observed = new Set([body]);
    const include = (a, b) => a ? {
      left: Math.min(a.left, b.left), top: Math.min(a.top, b.top),
      right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom),
    } : { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
    let bounds = null;
    let base = null;
    let overlays = null;
    let remaining = 1200;
    const range = document.createRange();
    const add = (rect, overlay) => {
      if (!rect.width || !rect.height) return true;
      if (rect.left < -1 || rect.top < -1 || rect.right > width + 1 || rect.bottom > height + 1) return false;
      bounds = include(bounds, rect);
      if (overlay) overlays = include(overlays, rect);
      else base = include(base, rect);
      return true;
    };
    const visit = (el, overlay) => {
      if (--remaining < 0) return false;
      const css = getComputedStyle(el);
      if (css.display === "none" || css.opacity === "0") return true;
      observed.add(el);
      const rect = el.getBoundingClientRect();
      const backdrop = rect.width >= width * 0.9 && rect.height >= height * 0.9;
      const border = ["Top", "Right", "Bottom", "Left"].some(side => parseFloat(css["border" + side + "Width"]) > 0);
      const graphic = el.matches("img,video,audio,canvas,svg,iframe,object,embed,input,select,textarea,button,hr");
      overlay ||= css.position === "fixed" || css.position === "absolute" ||
        el.matches('dialog[open],[popover],[role="menu"],[role="listbox"],[role="tooltip"]');
      if (css.visibility === "visible") {
        // A flat, undecorated page-sized surface can sit behind a smaller component.
        const flat = css.backgroundColor !== "rgba(0, 0, 0, 0)" && (!backdrop || css.borderRadius !== "0px");
        const painted = graphic || flat || border || css.boxShadow !== "none" || css.outlineStyle !== "none" || css.backgroundImage !== "none";
        if (el.shadowRoot || el.matches(":modal") || css.filter !== "none" || css.clipPath !== "none" || css.contentVisibility === "auto") return false;
        if (["::before", "::after"].some(pseudo => !["none", "normal"].includes(getComputedStyle(el, pseudo).content))) return false;
        if (painted && !add(rect, overlay)) return false;
      }
      if (graphic) return true;
      for (const node of el.childNodes) {
        if (node.nodeType === Node.ELEMENT_NODE && !visit(node, overlay)) return false;
        if (node.nodeType === Node.TEXT_NODE && css.visibility === "visible" && node.textContent.trim()) {
          range.selectNodeContents(node);
          if (!add(range.getBoundingClientRect(), overlay)) return false;
        }
      }
      return true;
    };
    const safe = getComputedStyle(root).backgroundImage === "none" && visit(body, false);
    observe(observed);
    return safe && bounds ? { bounds, base, overlays } : null;
  };

  const measureContent = (mode, focus) => {
    let pending = 0;
    let viewport = 0;
    let width = 0;
    let lastHeight;
    let lastBounds;
    let needsHeight = false;
    const body = document.body;
    const measure = (force) => {
      needsHeight ||= force;
      if (pending) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        const resizedOnly = !needsHeight && width === innerWidth && viewport !== innerHeight;
        needsHeight = false;
        viewport = innerHeight;
        width = innerWidth;
        if (width < 1 || viewport < 1) return;
        if (mode && !resizedOnly) {
          const next = measureHeight(body, mode === "fluid");
          changes.takeRecords();
          if (next !== lastHeight && Number.isFinite(next)) {
            lastHeight = next;
            send({ contentHeight: next });
          }
        }
        if (focus) {
          const result = { width, height: viewport, ...measureBounds(body, observe) };
          const key = JSON.stringify(result);
          if (key !== lastBounds) {
            lastBounds = key;
            send({ contentBounds: result });
          }
        }
      });
    };
    const changed = () => measure(true);
    const resized = () => measure(false);
    const sizes = new ResizeObserver(resized);
    sizes.observe(body);
    let observed = new Set([body]);
    const observe = (next) => {
      for (const el of observed) if (!next.has(el)) sizes.unobserve(el);
      for (const el of next) if (!observed.has(el)) sizes.observe(el);
      observed = next;
    };
    const changes = new MutationObserver(changed);
    changes.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    const events = focus ? ["load", "scroll", "toggle", "transitionend", "animationend"] : ["load"];
    for (const event of events) document.addEventListener(event, changed, true);
    document.fonts?.addEventListener("loadingdone", changed);
    addEventListener("resize", resized);
    changed();
    return () => {
      cancelAnimationFrame(pending);
      sizes.disconnect();
      changes.disconnect();
      for (const event of events) document.removeEventListener(event, changed, true);
      document.fonts?.removeEventListener("loadingdone", changed);
      removeEventListener("resize", resized);
    };
  };
  const updateMeasurement = () => {
    if (!document.body) return;
    const mode = config?.measure === "fluid" && height !== undefined ? undefined : config?.measure;
    const focus = config?.bounds === true;
    const key = (mode ?? "") + focus;
    if (key === measurementKey) return;
    measurementKey = key;
    stopMeasuring?.();
    stopMeasuring = mode || focus ? measureContent(mode, focus) : undefined;
  };
  addEventListener("DOMContentLoaded", updateMeasurement, { once: true });
  const controlListeners = new Set();
  const playbackListeners = new Set();
  const contextListeners = new Set();

  const send = (message) => {
    if (session) parent.postMessage({ channel, session, ...message }, hostOrigin);
  };
  const subscribe = (listeners, listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  window.wildcranePreview = Object.freeze({
    get context() { return context; },
    resize(value) {
      if (!Number.isFinite(value)) return;
      height = value;
      updateMeasurement();
      send({ height });
    },
    setControls(value) {
      controls = structuredClone(value);
      send({ controls });
    },
    setPlayback(value) {
      playback = structuredClone(value);
      send({ playback });
    },
    onPlayback: (listener) => subscribe(playbackListeners, listener),
    onControl: (listener) => subscribe(controlListeners, listener),
    onContext: (listener) => subscribe(contextListeners, listener),
  });
  const setStyle = (name, value) => {
    const previous = style.getPropertyValue(name);
    const priority = style.getPropertyPriority(name);
    style.setProperty(name, value, "important");
    return () => style.setProperty(name, previous, priority);
  };
  const focusChanged = () => {
    if (!config) return;
    const fixed = syncFixedCanvas();
    const focused = config.enabled && document.hasFocus();
    if (focused) {
      if (!fixed) restoreScroll ??= setStyle("overscroll-behavior", "contain");
    } else {
      restoreScroll?.();
      restoreScroll = undefined;
      if (document.pointerLockElement) document.exitPointerLock();
      if (config.full && wasFocused) send({ phase: "cancel", points: [] });
    }
    wasFocused = focused;
    send({ focused });
  };

  addEventListener("message", (event) => {
    if (event.source !== parent || (hostOrigin && event.origin !== hostOrigin)) return;
    const data = event.data;
    if (data?.channel !== channel || typeof data.session !== "string") return;
    if (!data.config) {
      if (!session || data.session !== session) return;
      const action = data.playbackAction;
      if (action && (action.type === "play" || action.type === "pause" ||
        (action.type === "seek" && Number.isFinite(action.time) && action.time >= 0) ||
        (action.type === "rate" && Number.isFinite(action.rate) && action.rate > 0) ||
        (action.type === "muted" && typeof action.muted === "boolean"))) {
        for (const listener of playbackListeners) listener(action);
      }
      const control = data.control;
      if (typeof control?.id === "string" &&
        (typeof control.value === "string" || typeof control.value === "boolean")) {
        for (const listener of controlListeners) listener(control.id, control.value);
      }
      return;
    }
    hostOrigin = event.origin;
    const newSession = session !== data.session;
    session = data.session;
    const wasFull = config?.full;
    config = data.config;
    if (newSession && stopMeasuring) {
      stopMeasuring();
      stopMeasuring = undefined;
      measurementKey = undefined;
    }
    updateMeasurement();
    if (!wasFull && config.full) restoreTouch = setStyle("touch-action", "pan-x pan-y");
    if (config.full) {
      style.setProperty("touch-action", config.zoomed ? "none" : "pan-x pan-y", "important");
    } else if (wasFull) {
      restoreTouch?.();
      gesture = false;
      start = null;
    }
    if (newSession) {
      if (height !== undefined) send({ height });
      if (controls !== undefined) send({ controls });
      if (playback !== undefined) send({ playback });
    }
    if (data.context) {
      const key = JSON.stringify(data.context);
      if (contextKey !== key) {
        contextKey = key;
        context = Object.freeze({ ...data.context, sharedState: Object.freeze(data.context.sharedState) });
        for (const listener of contextListeners) listener(context);
      }
    }
    focusChanged();
  });
  addEventListener("focus", focusChanged);
  addEventListener("blur", focusChanged);
  addEventListener("pointerdown", () => {
    if (config?.enabled) window.focus();
    focusChanged();
  }, { capture: true });
  document.addEventListener("pointerlockchange", () => {
    const next = !!document.pointerLockElement;
    if (locked && !next) unlockedAt = performance.now();
    locked = next;
    if (locked && config && !config.enabled) document.exitPointerLock();
  });
  addEventListener("keydown", (event) => {
    if (!config?.enabled || !event.isTrusted || !document.hasFocus()) return;
    if (config.pageKeys && (event.key === "ArrowLeft" || event.key === "ArrowRight")
      && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && !event.target?.closest?.('input,textarea,select,[contenteditable="true"]')) {
      event.preventDefault();
      send({ step: event.key === "ArrowLeft" ? -1 : 1 });
      return;
    }
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (document.pointerLockElement) {
      document.exitPointerLock();
    } else if (!event.repeat && performance.now() - unlockedAt > 150) {
      send({ escape: true });
    }
  }, { capture: true });

  const point = (event) => ({ x: event.clientX, y: event.clientY });
  for (const phase of ["start", "move", "end", "cancel"]) {
    addEventListener("touch" + phase, (event) => {
      if (!config?.enabled || !config.full) return;
      lastTouch = performance.now();
      if (phase === "start" && event.touches.length === 1) start = point(event.touches[0]);
      const first = event.touches[0];
      const moved = phase === "move" && start && first && Math.hypot(first.clientX - start.x, first.clientY - start.y) * config.scale > 6;
      if (event.touches.length > 1 || (config.zoomed && moved)) gesture = true;
      if (gesture && event.cancelable) event.preventDefault();
      send({ phase, points: [...event.touches].map(point), changed: event.changedTouches[0] && point(event.changedTouches[0]) });
      if (!event.touches.length || phase === "cancel") gesture = false;
    }, { passive: false, capture: true });
  }
  addEventListener("dblclick", (event) => {
    if (!config?.enabled || !config.full || performance.now() - lastTouch < 700) return;
    event.preventDefault();
    send({ double: point(event) });
  });
  let mouse;
  let dragged = false;
  addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    dragged = false;
    if (!config?.enabled || !config.full || !config.zoomed) return;
    mouse = point(event);
    send({ phase: "start", points: [mouse] });
  }, true);
  addEventListener("pointermove", (event) => {
    if (!mouse || event.pointerType !== "mouse") return;
    if (!dragged && Math.hypot(event.clientX - mouse.x, event.clientY - mouse.y) * config.scale > 6) {
      dragged = true;
      event.target.setPointerCapture?.(event.pointerId);
    }
    if (dragged) send({ phase: "move", points: [point(event)] });
  }, true);
  for (const type of ["pointerup", "pointercancel", "lostpointercapture", "blur"]) {
    addEventListener(type, () => {
      if (!mouse) return;
      mouse = undefined;
      send({ phase: "end", points: [] });
    }, true);
  }
  addEventListener("dragstart", (event) => {
    if (mouse || (syncFixedCanvas() && event.target instanceof Element && event.target.closest("img"))) {
      event.preventDefault();
    }
  }, true);
  addEventListener("click", (event) => {
    if (!dragged) return;
    dragged = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  addEventListener("wheel", (event) => {
    if (!config?.pinch || !event.ctrlKey) return;
    event.preventDefault();
    send({ wheel: event.deltaY, point: point(event) });
  }, { passive: false });
  parent.postMessage({ channel, ready: true }, "*");
})(${JSON.stringify(HTML_PREVIEW_CHANNEL)})</script>`;
