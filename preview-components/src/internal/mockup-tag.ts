import type { MotionAspect, PreviewFrame } from './frame-variants';
import type { LegacyDevicePreview } from './legacy-device-preview';
import type { AssetAccess } from './asset-store';
// Asset 与旧 Mockup 标签共用卡片资源清单和延迟加载视图。

import type { Cue } from "./format/captions";
import type { CanvasSize } from "./preview-canvas";
import { type Shot } from "./format/compare";
import type { BridgeContext } from "./bridge-context";
import type { StoryboardView } from "./storyboard";

export * from "./tags";

export { DEFAULT_PREVIEW_CANVAS } from "./preview-canvas";

export type InlineImage = { load?: () => Promise<{ url: string } | { access: () => Promise<AssetAccess> }>; pending?: boolean; retry?: () => void };
export type ArticleFile = { text: string; href: string; image?: (src: string) => InlineImage | undefined };

/** What one artifact version draws as, once loaded. */
export type Drawn = {
  src: string;
  /** A whole HTML document, for the frame's iframe. */
  doc?: string;
  page?: string;
  scripts?: boolean;
  frame?: PreviewFrame;
  legacyDevice?: LegacyDevicePreview;
  canvasSize?: CanvasSize;
  motionSize?: CanvasSize;
  bundleBase?: string;
  nativeBundle?: boolean;
  image?: string;
  imageFallbacks?: string[];
  imageAccess?: () => Promise<AssetAccess>;
  mediaAccess?: { kind: "audio" | "video"; load: () => Promise<AssetAccess> };
  media?: { kind: "video" | "audio"; href: string; fallbacks?: string[] };
  file?: { name: string; load: () => Promise<string> };
  article?: ArticleFile;
  /** A text file, shown as its text: `lang` colours it, `diff` for a `.diff` or `.patch`. */
  code?: { text: string; lang: string; href: string };
  /** The note in its place. */
  error?: string;
};

export type ArchiveEntry = { path: string; blob: Blob };
export type ArchiveResult = { files: ArchiveEntry[]; missing: string[]; preparing: string[] };
export type ArchiveDownload = {
  fallbackName: string;
  load: (onProgress?: (done: number, total: number) => void) => Promise<ArchiveResult>;
};

export type CompareSide = Drawn & {
  download?: MockupView["download"];
  archive?: ArchiveDownload;
};

/** Two sides sharing one player and how its play bar is cut (#1740, #1803). */
export type CompareSides = { a: CompareSide; b: CompareSide; shots?: Shot[] };

/** A preview dependency that can be read again after background preparation. */
export class AssetPreparing extends Error {
  constructor(readonly retryAfterMs: number) {
    super("Asset is preparing.");
    this.name = "AssetPreparing";
  }
}

/** One shared player or two independent Assets. */
export type CompareSpec = {
  label: string;
  aLabel: string;
  bLabel: string;
  motion?: boolean;
  motionAspect?: MotionAspect;
  load: () => Promise<CompareSides | { sides: [MockupView, MockupView]; shots?: Shot[] }>;
};

/** A developer's component (#2006), framed on its own origin. `load` fails for any reason the
 *  frame cannot be drawn; `save` is there for those who may save. */
export type ComponentSpec = {
  load: () => Promise<{ url: string; context: BridgeContext }>;
  save: ((content: unknown) => Promise<{ version: number }>) | null;
  file: { name: string; load: () => Promise<string> };
};

export type DelimitedSpec = {
  file: NonNullable<Drawn["file"]>;
  delimiter: "," | "\t";
  load: () => Promise<{ text: string | null } | { error: "encoding" }>;
};

export type DocumentSpec = { file: NonNullable<Drawn["file"]>; load: (() => Promise<Blob>) | null };

export type ModelSpec = { file: NonNullable<Drawn["file"]>; format: "glb"; load: () => Promise<Blob> };

export type WorkbookSpec = { file: { name: string; load: () => Promise<string> }; load: () => Promise<Blob> };

export type CaptionFile = {
  src: string;
  loading?: true;
  retry?: () => void;
  load?: () => Promise<Cue[]>;
  download?: NonNullable<MockupView["download"]>;
};

/** What the card page draws for one tag: a preview still to load, or the note saying why not. */
export type MockupView = Drawn & {
  reload?: () => Promise<MockupView>;
  notice?: string;
  retry?: () => void;
  component?: ComponentSpec;
  /** Loaded once it scrolls near (#906). `screen` marks an HTML page, laid out on a device. */
  deferred?: { load: () => Promise<Drawn>; screen: boolean; pageKey?: string };
  storyboard?: () => Promise<StoryboardView>;
  compare?: CompareSpec;
  workbook?: WorkbookSpec;
  model?: ModelSpec;
  document?: DocumentSpec;
  delimited?: DelimitedSpec;
  /** Its artifact is still being read. */
  loading?: true;
  /** The original file, to download. */
  download?: { name: string; load: () => Promise<string> };
  /** Directory-bundle archive download (.zip) preserving relative dependencies. */
  archive?: ArchiveDownload;
};

/** Every path a body's tags name: variants, `<Compare>` sides and `<Storyboard>`s included. */
export { bodySources } from "./references";
