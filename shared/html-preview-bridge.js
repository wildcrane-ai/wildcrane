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
  const measureContent = () => {
    let pending = 0;
    let viewport = 0;
    let width = 0;
    let last;
    const body = document.body;
    const measure = (force) => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => {
        const resizedOnly = !force && width === innerWidth && viewport !== innerHeight;
        viewport = innerHeight;
        width = innerWidth;
        if (resizedOnly) return;
        // Root scrollHeight has a viewport-height floor, so it cannot report shrinking content.
        const rect = body.getBoundingClientRect();
        const css = getComputedStyle(body);
        let bottom = rect.bottom;
        if (body.scrollHeight > body.clientHeight) bottom = Math.max(bottom, rect.top + body.scrollHeight);
        if (parseFloat(css.minHeight) >= innerHeight && body.scrollHeight <= body.clientHeight) {
          const range = document.createRange();
          range.selectNodeContents(body);
          bottom = range.getBoundingClientRect().bottom + (parseFloat(css.paddingBottom) || 0);
        }
        const next = Math.ceil(bottom + scrollY + (parseFloat(css.marginBottom) || 0));
        if (next !== last && Number.isFinite(next)) {
          last = next;
          send({ contentHeight: Math.max(1, next) });
        }
      });
    };
    const changed = () => measure(true);
    const resized = () => measure(false);
    const sizes = new ResizeObserver(resized);
    sizes.observe(body);
    const changes = new MutationObserver(changed);
    changes.observe(body, { subtree: true, childList: true, attributes: true, characterData: true });
    document.addEventListener("load", changed, true);
    document.fonts?.addEventListener("loadingdone", changed);
    addEventListener("resize", resized);
    changed();
    return () => {
      cancelAnimationFrame(pending);
      sizes.disconnect();
      changes.disconnect();
      document.removeEventListener("load", changed, true);
      document.fonts?.removeEventListener("loadingdone", changed);
      removeEventListener("resize", resized);
    };
  };
  const updateMeasurement = () => {
    if (config?.measure && document.body) stopMeasuring ??= measureContent();
    else if (stopMeasuring) {
      stopMeasuring();
      stopMeasuring = undefined;
    }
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
    const focused = config.enabled && document.hasFocus();
    if (focused) {
      restoreScroll ??= setStyle("overscroll-behavior", "contain");
    } else {
      restoreScroll?.();
      restoreScroll = undefined;
      if (document.pointerLockElement) document.exitPointerLock();
      if (config.full) send({ phase: "cancel", points: [] });
    }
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
      if (!config?.full) return;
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
    if (!config?.full || performance.now() - lastTouch < 700) return;
    event.preventDefault();
    send({ double: point(event) });
  });
  addEventListener("wheel", (event) => {
    if (!config?.pinch || !event.ctrlKey) return;
    event.preventDefault();
    send({ wheel: event.deltaY, point: point(event) });
  }, { passive: false });
  parent.postMessage({ channel, ready: true }, "*");
})(${JSON.stringify(HTML_PREVIEW_CHANNEL)})</script>`;
