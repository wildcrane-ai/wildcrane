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

export function mountMotion(aspect: string) {
  const view = document.documentElement.dataset.motionThumbnail;
  const thumbnail = view !== undefined;
  const loopThumbnail = view === "loop";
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
  addEventListener("error", (event) => {
    const target = event.target;
    if (target instanceof Element && target.tagName === "SCRIPT") {
      fail();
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
    if (/^script-src\b/i.test(directive)) fail();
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
  });
  const applyContext = ({ sharedState }: PreviewFrameApi["context"]) => {
    document.documentElement.dataset.motionAspectRatio = sharedState[aspect] === "9:16" ? "9:16" : "16:9";
  };
  applyContext(sdk.context);
  sdk.onContext(applyContext);

  addEventListener("DOMContentLoaded", () => {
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
    const fit = () => {
      // HyperFrames sizes the root inline. Keep author CSS responsive and use its size as a fallback.
      for (const { name, authored, priority } of dimensions) {
        const declared = root.style.getPropertyValue("--comp-" + name);
        if (declared && declared === root.style.getPropertyValue(name) && authored !== declared) {
          root.style.setProperty(name, authored, priority);
        }
      }
      const { offsetWidth: width, offsetHeight: height } = root;
      if (!width || !height) return;
      const scale = Math.min(innerWidth / width, innerHeight / height);
      root.style.scale = String(scale);
      root.style.transformOrigin = "top left";
      root.style.translate = `${(innerWidth - width * scale) / 2 - root.offsetLeft}px ${(innerHeight - height * scale) / 2 - root.offsetTop}px`;
    };
    const size = new ResizeObserver(fit);
    size.observe(root);
    addEventListener("resize", fit);
    fit();
  }, { once: true });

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
    console.error = originalConsoleError;
  }, { once: true });
}
