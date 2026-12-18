export const PREVIEW_ICONS = [
  "desktop", "mobile", "tablet", "laptop", "tablet-landscape", "foldable", "code", "eye", "layers", "grid", "sun", "moon", "play", "pause",
  "refresh", "sliders", "zoom-in", "zoom-out", "landscape", "portrait",
] as const;

export type PreviewIcon = typeof PREVIEW_ICONS[number];
type Choice = { value: string; label: string };
type Selection = { value: string; shared?: boolean };

export type PreviewControl = { id: string; label: string } & (
  | (Selection & { type: "segmented"; options: (Choice & { icon?: PreviewIcon })[] })
  | (Selection & { type: "dropdown"; options: Choice[] })
  | { type: "button"; icon?: PreviewIcon; pressed?: boolean; disabled?: boolean }
);

export type PreviewMode = "card" | "set" | "compare" | "storyboard" | "fullscreen";

export type MotionPreviewState = {
  "motion-aspect-ratio": "16:9" | "9:16";
};

export type PreviewContext = {
  locale: "zh" | "en";
  mode: PreviewMode;
  sharedState: Record<string, string> & Partial<MotionPreviewState>;
};

export type PreviewPlayback = {
  duration: number;
  time: number;
  paused: boolean;
  ready?: boolean;
  failed?: boolean;
  loop?: boolean;
  rate?: number;
  muted?: boolean;
  hasAudio?: boolean;
};

export type PreviewPlaybackAction =
  | { type: "play" }
  | { type: "pause" }
  | { type: "seek"; time: number }
  | { type: "rate"; rate: number }
  | { type: "muted"; muted: boolean };

export type PreviewFrameApi = {
  readonly context: PreviewContext;
  resize(height: number): void;
  setControls(controls: PreviewControl[]): void;
  setPlayback(state: PreviewPlayback | null): void;
  onPlayback(listener: (action: PreviewPlaybackAction) => void): () => void;
  onControl(listener: (id: string, value: string | boolean) => void): () => void;
  onContext(listener: (context: PreviewContext) => void): () => void;
};
