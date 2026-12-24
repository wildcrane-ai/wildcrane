/// <reference lib="dom" />
import type { PreviewFrameApi, PreviewPlayback } from "../../../preview-components/src/internal/preview-frame-sdk";

type MotionPlayer = {
  play(): void;
  pause(): void;
  seek(time: number, options: { keepPlaying: boolean }): void;
  getTime(): number;
  getDuration(): number;
  isPlaying(): boolean;
};

export function mountMotion(
  aspect: string,
  sizes?: Record<"16:9" | "9:16", { width: number; height: number }>,
) {
  const view = document.documentElement.dataset.motionThumbnail;
  const thumbnail = view !== undefined;
  const loopThumbnail = view === "loop";
  const aspectSizes = sizes ?? { "16:9": { width: 1920, height: 1080 }, "9:16": { width: 1080, height: 1920 } };
  const frame = window as Window & {
    wildcranePreview?: PreviewFrameApi;
    __player?: MotionPlayer;
    __hf?: object;
    __renderReady?: boolean;
    __hfStartupError?: string;
  };
  const sdk = frame.wildcranePreview;
  if (!sdk) return;
  let player: MotionPlayer | undefined;
  let muted = true;
  let rate = 1;
  let fps = 30;
  let heldAtEnd = false;
  let failed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let last: PreviewPlayback | undefined;
  sdk.setPlayback({ duration: 0, time: 0, paused: true, ready: false, loop: true, muted, hasAudio: false });
  const fail = () => {
    if (failed) return;
    failed = true;
    if (timer !== undefined) clearInterval(timer);
    try { player?.pause(); } catch { /* ignore teardown errors */ }
    try { frame.__player?.pause(); } catch { /* ignore teardown errors */ }
    last = { duration: 0, time: 0, paused: true, ready: false, failed: true, loop: true, muted, hasAudio: false };
    sdk.setPlayback(last);
  };
  const isBenignError = (message: unknown) =>
    typeof message === "string" && /^ResizeObserver loop\b/.test(message);
  const isCloudflareInsightsUrl = (raw: unknown) => {
    if (typeof raw !== "string" || !raw) return false;
    try {
      const normalized = raw.startsWith("//") ? `https:${raw}` : raw;
      const url = new URL(normalized, location.href);
      return (url.protocol === "https:" || url.protocol === "http:") &&
        url.hostname.toLowerCase() === "static.cloudflareinsights.com";
    } catch {
      return false;
    }
  };
  const isCloudflareInsightsScript = (el: Element) => {
    const src = el.getAttribute("src") ?? (el as HTMLScriptElement).src;
    return el.hasAttribute("data-cf-beacon") || isCloudflareInsightsUrl(src);
  };
  addEventListener("error", (event) => {
    const target = event.target;
    if (target instanceof Element && target.tagName === "SCRIPT") {
      if (!isCloudflareInsightsScript(target)) fail();
      return;
    }
    if (target === window || event instanceof ErrorEvent) {
      if (!isBenignError((event as ErrorEvent).message)) fail();
    }
  }, true);
  addEventListener("unhandledrejection", (event) => {
    const reason = event.reason as { name?: unknown } | undefined;
    if (reason?.name === "NotAllowedError") return;
    fail();
  });
  addEventListener("securitypolicyviolation", (event) => {
    const directive = event.effectiveDirective || event.violatedDirective || "";
    if (!/^script-src\b/i.test(directive)) return;
    const target = event.target;
    if (isCloudflareInsightsUrl(event.blockedURI) ||
        (target instanceof Element && target.tagName === "SCRIPT" && isCloudflareInsightsScript(target))) {
      return;
    }
    fail();
  });
  const originalConsoleError = console.error;
  console.error = function (...args: unknown[]) {
    originalConsoleError.apply(this, args);
    const first = args[0];
    if (typeof first === "string" &&
      (first.startsWith("[HyperFrames] composition script error:") ||
       first.startsWith("[hyperframes] scene timeline callback threw:"))) {
      fail();
    }
  };
  const mute = (value: boolean) => {
    muted = value;
    window.postMessage({ source: "hf-parent", type: "control", action: "set-muted", muted }, "*");
  };
  sdk.onPlayback((action) => {
    if (failed || !player) return;
    switch (action.type) {
      case "play": heldAtEnd = false; player.play(); break;
      case "pause": player.pause(); break;
      case "seek": {
        const duration = player.getDuration();
        heldAtEnd = action.time >= duration;
        const time = heldAtEnd ? Math.max(0, duration - 1 / fps) : action.time;
        player.seek(time, { keepPlaying: !heldAtEnd && player.isPlaying() });
        break;
      }
      case "rate":
        rate = action.rate;
        window.postMessage({ source: "hf-parent", type: "control", action: "set-playback-rate", playbackRate: rate }, "*");
        break;
      case "muted": mute(action.muted); break;
    }
    report();
  });
  let hostAspect: "16:9" | "9:16" | undefined;
  let fit: (() => void) | undefined;
  let fitFrame = 0;
  let fitFollowup = 0;
  let sizeObserver: ResizeObserver | undefined;
  const cancelScheduledFit = () => {
    if (fitFrame) { cancelAnimationFrame(fitFrame); fitFrame = 0; }
    if (fitFollowup) { cancelAnimationFrame(fitFollowup); fitFollowup = 0; }
  };
  const scheduleFit = () => {
    if (!fit) return;
    cancelScheduledFit();
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0;
      fit?.();
      fitFollowup = requestAnimationFrame(() => {
        fitFollowup = 0;
        fit?.();
      });
    });
  };
  const applyContext = ({ sharedState }: PreviewFrameApi["context"], fromHost = false) => {
    const raw = sharedState[aspect];
    const next: "16:9" | "9:16" = raw === "9:16" ? "9:16" : "16:9";
    if (fromHost && (raw === "9:16" || raw === "16:9")) hostAspect = next;
    document.documentElement.dataset.motionAspectRatio = next;
    fit?.();
    scheduleFit();
  };
  applyContext(sdk.context, false);
  sdk.onContext((context) => applyContext(context, true));

  const setup = () => {
    const root = document.querySelector<HTMLElement>('[data-composition-id][data-root="true"]')
      ?? document.querySelector<HTMLElement>("[data-composition-id]");
    if (!root) return;
    const declaredFps = Number(root.dataset.fps);
    if (Number.isFinite(declaredFps) && declaredFps > 0) fps = declaredFps;
    const dimensions = (["width", "height"] as const).map(name => ({
      name, authored: root.style.getPropertyValue(name), priority: root.style.getPropertyPriority(name),
    }));
    const style = document.createElement("style");
    style.textContent = "html,body{width:100%!important;height:100%!important;overflow:hidden}" +
      ":where([data-motion-preview-root]){width:var(--comp-width);height:var(--comp-height)}";
    document.head.append(style);
    root.setAttribute("data-motion-preview-root", "");
    fit = () => {
      // HyperFrames sizes the root inline. Keep author CSS responsive and use its size as a fallback.
      for (const { name, authored, priority } of dimensions) {
        const declared = root.style.getPropertyValue("--comp-" + name);
        if (declared && declared === root.style.getPropertyValue(name) && authored !== declared) {
          root.style.setProperty(name, authored, priority);
        }
      }
      const { offsetWidth: width, offsetHeight: height } = root;
      if (!width || !height) return;
      const docEl = document.documentElement;
      const rect = docEl.getBoundingClientRect();
      const measuredWidth = docEl.clientWidth || rect.width || innerWidth;
      const measuredHeight = docEl.clientHeight || rect.height || innerHeight;
      const target = hostAspect ? aspectSizes[hostAspect] : undefined;
      const validMeasured = measuredWidth > 0 && measuredHeight > 0;
      const useTarget = !!target && (
        !validMeasured || Math.abs((measuredWidth / measuredHeight) / (target.width / target.height) - 1) > 0.05
      );
      const viewportWidth = useTarget ? target.width : measuredWidth;
      const viewportHeight = useTarget ? target.height : measuredHeight;
      if (!viewportWidth || !viewportHeight) return;
      const scale = Math.min(viewportWidth / width, viewportHeight / height);
      root.style.scale = String(scale);
      root.style.transformOrigin = "top left";
      root.style.translate = `${(viewportWidth - width * scale) / 2 - root.offsetLeft}px ${(viewportHeight - height * scale) / 2 - root.offsetTop}px`;
    };
    sizeObserver = new ResizeObserver(() => fit?.());
    sizeObserver.observe(document.documentElement);
    sizeObserver.observe(root);
    addEventListener("resize", fit);
    fit();
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", setup, { once: true });
  else setup();

  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const audioSelector = 'audio[data-start]:not([muted]), video[data-start]:not([muted]):is(:not([data-has-audio]), [data-has-audio="true"])';
  const report = () => {
    if (failed) return;
    if (frame.__hfStartupError) {
      fail();
      return;
    }
    if (frame.__hf && frame.__renderReady !== true) return;
    const runtime = frame.__player;
    const duration = runtime?.getDuration();
    if (!runtime || !duration || !Number.isFinite(duration) || duration < 0) return;
    if (player !== runtime) {
      player = runtime;
      mute(true);
      if (thumbnail && loopThumbnail && !reduceMotion.matches) player.play();
    }
    const paused = !runtime.isPlaying();
    const time = heldAtEnd && paused ? duration : runtime.getTime();
    if (thumbnail) {
      if (loopThumbnail && !reduceMotion.matches && paused && time >= duration - 0.04) {
        runtime.seek(0, { keepPlaying: false });
        runtime.play();
      }
      return;
    }
    const hasAudio = Array.from(document.querySelectorAll<HTMLMediaElement>(audioSelector)).some(media => {
      if (!media.currentSrc && !media.getAttribute("src") && !media.querySelector("source[src]")) return false;
      if (media.localName === "audio" || media.dataset.hasAudio === "true") return true;
      const video = media as HTMLVideoElement & {
        audioTracks?: { length: number }; mozHasAudio?: boolean; webkitAudioDecodedByteCount?: number;
      };
      return (video.audioTracks?.length ?? 0) > 0 || video.mozHasAudio === true || (video.webkitAudioDecodedByteCount ?? 0) > 0;
    });
    if (last?.time === time && last.duration === duration && last.paused === paused && last.rate === rate &&
        last.muted === muted && last.hasAudio === hasAudio) return;
    last = { duration, time, paused, rate, muted, ready: true, loop: true, hasAudio };
    sdk.setPlayback(last);
  };
  if (!failed) timer = setInterval(report, 80);
  addEventListener("pagehide", () => {
    if (timer !== undefined) clearInterval(timer);
    cancelScheduledFit();
    sizeObserver?.disconnect();
    if (fit) removeEventListener("resize", fit);
    console.error = originalConsoleError;
  }, { once: true });
}
