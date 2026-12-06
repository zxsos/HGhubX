import { useSyncExternalStore } from "react";
import { readDynamicColorEnabled, STORAGE_KEYS, writeDynamicColorEnabled } from "../storage/storage";

export type DynamicColorTheme = "dark" | "light";

export type TonalPalette = Partial<Record<string, string>>;

export type DynamicColorPalette = {
  supported: true;
  api?: number;
  accent1: TonalPalette;
  accent2: TonalPalette;
  neutral1: TonalPalette;
  neutral2: TonalPalette;
};

export type DynamicColorSnapshot = {
  supported: boolean;
  enabled: boolean;
};

type Rgb = readonly [number, number, number];

type AndroidDynamicColorBridge = {
  getDynamicColorPalette?: () => string;
};

type DynamicColorWindow = Window & {
  __HG_DYNAMIC_COLOR__?: unknown;
  __HG_ANDROID__?: AndroidDynamicColorBridge;
};

const DEFAULT_DARK_META_COLOR = "#121212";
const DEFAULT_LIGHT_META_COLOR = "#eeece7";
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

const DYNAMIC_COLOR_PROPS = [
  "--p-canvas",
  "--p-bg",
  "--p-s1",
  "--p-s2",
  "--p-s3",
  "--p-s4",
  "--p-on",
  "--p-mut",
  "--p-dim",
  "--p-primary",
  "--p-on-primary",
  "--p-accent",
  "--p-pc",
  "--p-on-pc",
  "--p-sec",
  "--p-on-sec",
  "--p-glow",
  "--p-hover",
  "--p-tint",
  "--ios-edge",
  "--ios-highlight",
  "--glass-bg",
  "--glass-bg-strong",
  "--ios-glass",
  "--ios-glass-solid",
  "--ios-selected",
  "--motion-ink",
  "--motion-on-ink",
  "--motion-paper",
  "--motion-paper-2",
  "--motion-accent",
  "--dyn-nav-bg",
  "--dyn-nav-drop-bg",
  "--dyn-nav-drop-border",
  "--dyn-nav-item",
  "--dyn-nav-item-active",
  "--dyn-nav-glow",
  "--dyn-dialog-bg",
  "--dyn-video-nav-bg",
  "--dyn-video-nav-bg-solid",
  "--dyn-video-nav-border",
  "--dyn-video-nav-drop-bg",
  "--dyn-video-nav-drop-border",
  "--dyn-video-nav-item",
  "--dyn-video-nav-item-active",
  "--dyn-video-nav-glow",
  "--dyn-video-accent",
  "--dyn-video-accent-soft",
  "--dyn-video-accent-glow",
  "--dyn-video-accent-ring",
] as const;

type DynamicColorProp = (typeof DYNAMIC_COLOR_PROPS)[number];

let currentPalette: DynamicColorPalette | null = null;
let currentPaletteSignature = "";
let currentEnabled: boolean = readDynamicColorEnabled();
let lastAppliedSignature = "";
let lastResolvedTheme: DynamicColorTheme | null = null;
let initialized = false;
let snapshot: DynamicColorSnapshot = { supported: false, enabled: currentEnabled };
const listeners = new Set<() => void>();

function isTvEdition(): boolean {
  return typeof document !== "undefined" && document.documentElement.dataset.appEdition === "tv";
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function parseHex(raw: unknown): Rgb | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = /^#(?:[0-9a-f]{2})?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(trimmed);
  if (!match) return null;
  return [
    parseInt(match[1], 16),
    parseInt(match[2], 16),
    parseInt(match[3], 16),
  ];
}

function toHex([r, g, b]: Rgb): string {
  const hex = (n: number) => clampByte(n).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function rgba([r, g, b]: Rgb, alpha: number): string {
  const roundedAlpha = Math.round(Math.max(0, Math.min(1, alpha)) * 1000) / 1000;
  return `rgba(${clampByte(r)}, ${clampByte(g)}, ${clampByte(b)}, ${roundedAlpha})`;
}

function mixRgb(a: Rgb, b: Rgb, ratio: number): Rgb {
  const t = Math.max(0, Math.min(1, ratio));
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

function relativeLuminance([r, g, b]: Rgb): number {
  const channel = (value: number) => {
    const s = clampByte(value) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function ensureContrast(fg: Rgb, bg: Rgb, minRatio: number, towardLight: boolean): Rgb {
  if (contrastRatio(fg, bg) >= minRatio) return fg;
  const target = towardLight ? WHITE : BLACK;
  if (contrastRatio(target, bg) < minRatio) {
    return contrastRatio(WHITE, bg) >= contrastRatio(BLACK, bg) ? WHITE : BLACK;
  }
  let low = 0;
  let high = 1;
  for (let i = 0; i < 14; i++) {
    const mid = (low + high) / 2;
    if (contrastRatio(mixRgb(fg, target, mid), bg) >= minRatio) {
      high = mid;
    } else {
      low = mid;
    }
  }
  return mixRgb(fg, target, high);
}

function sanitizeTonalPalette(raw: unknown): TonalPalette | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: TonalPalette = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = parseHex(value);
    if (parsed) {
      out[key] = toHex(parsed);
      count += 1;
    }
  }
  return count > 0 ? out : null;
}

function parsePalette(raw: unknown): DynamicColorPalette | null {
  let payload: unknown = raw;
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed) return null;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const obj = payload as Record<string, unknown>;
  if (obj.supported !== true) return null;
  const accent1 = sanitizeTonalPalette(obj.accent1);
  const neutral1 = sanitizeTonalPalette(obj.neutral1);
  if (!accent1 || !neutral1) return null;
  if (!accent1["200"] || !accent1["600"] || !neutral1["50"] || !neutral1["900"]) return null;
  const accent2 = sanitizeTonalPalette(obj.accent2) ?? accent1;
  const neutral2 = sanitizeTonalPalette(obj.neutral2) ?? neutral1;
  return {
    supported: true,
    api: typeof obj.api === "number" ? obj.api : undefined,
    accent1,
    accent2,
    neutral1,
    neutral2,
  };
}

function pickTone(group: TonalPalette, stop: string, fallback: Rgb): Rgb {
  return parseHex(group[stop]) ?? fallback;
}

export function computeDynamicColorTokens(
  palette: DynamicColorPalette,
  theme: DynamicColorTheme,
): { vars: Record<DynamicColorProp, string>; themeColor: string } {
  const { accent1, accent2, neutral1, neutral2 } = palette;

  const a1_10 = pickTone(accent1, "10", [247, 250, 255]);
  const a1_50 = pickTone(accent1, "50", [235, 243, 255]);
  const a1_100 = pickTone(accent1, "100", [211, 227, 253]);
  const a1_200 = pickTone(accent1, "200", [168, 199, 250]);
  const a1_600 = pickTone(accent1, "600", [11, 87, 208]);
  const a1_700 = pickTone(accent1, "700", [8, 66, 160]);
  const a1_800 = pickTone(accent1, "800", [6, 46, 111]);
  const a1_900 = pickTone(accent1, "900", [4, 30, 73]);

  const a2_100 = pickTone(accent2, "100", a1_100);
  const a2_700 = pickTone(accent2, "700", a1_700);
  const a2_800 = pickTone(accent2, "800", a1_800);
  const a2_900 = pickTone(accent2, "900", a1_900);

  const n1_0 = pickTone(neutral1, "0", WHITE);
  const n1_10 = pickTone(neutral1, "10", [251, 251, 251]);
  const n1_50 = pickTone(neutral1, "50", [242, 242, 242]);
  const n1_100 = pickTone(neutral1, "100", [227, 227, 227]);
  const n1_200 = pickTone(neutral1, "200", [199, 199, 199]);
  const n1_700 = pickTone(neutral1, "700", [71, 71, 71]);
  const n1_800 = pickTone(neutral1, "800", [48, 48, 48]);
  const n1_900 = pickTone(neutral1, "900", [27, 27, 27]);
  const n1_1000 = pickTone(neutral1, "1000", BLACK);

  const n2_50 = pickTone(neutral2, "50", n1_50);
  const n2_100 = pickTone(neutral2, "100", n1_100);
  const n2_200 = pickTone(neutral2, "200", n1_200);
  const n2_300 = pickTone(neutral2, "300", [168, 171, 171]);
  const n2_600 = pickTone(neutral2, "600", [94, 94, 94]);
  const n2_700 = pickTone(neutral2, "700", n1_700);
  const n2_800 = pickTone(neutral2, "800", n1_800);

  const videoBg = mixRgb(n1_900, a1_900, 0.14);
  const videoSurface = mixRgb(mixRgb(n1_900, n1_800, 0.42), a1_800, 0.16);
  const videoOn = ensureContrast(n1_50, videoSurface, 10.5, true);
  const videoAccent = ensureContrast(a1_200, videoSurface, 6.2, true);
  const videoPc = mixRgb(a1_700, videoBg, 0.14);
  const videoOnPc = ensureContrast(a1_100, videoPc, 7.0, true);
  const videoVars = {
    "--dyn-video-nav-bg": rgba(videoSurface, 0.78),
    "--dyn-video-nav-bg-solid": rgba(videoSurface, 0.90),
    "--dyn-video-nav-border": rgba(videoAccent, 0.28),
    "--dyn-video-nav-drop-bg": rgba(videoPc, 0.90),
    "--dyn-video-nav-drop-border": rgba(videoAccent, 0.38),
    "--dyn-video-nav-item": rgba(videoOn, 0.74),
    "--dyn-video-nav-item-active": toHex(videoOnPc),
    "--dyn-video-nav-glow": rgba(videoAccent, 0.26),
    "--dyn-video-accent": toHex(videoAccent),
    "--dyn-video-accent-soft": rgba(videoAccent, 0.86),
    "--dyn-video-accent-glow": rgba(videoAccent, 0.50),
    "--dyn-video-accent-ring": rgba(videoAccent, 0.28),
  };

  if (theme === "dark") {
    const canvas = mixRgb(mixRgb(n1_1000, n1_900, 0.56), a1_900, 0.08);
    const bg = mixRgb(n1_900, a1_900, 0.10);
    const s1 = mixRgb(mixRgb(n1_900, n1_800, 0.42), a1_800, 0.12);
    const s2 = mixRgb(mixRgb(n1_900, n1_800, 0.72), a1_700, 0.12);
    const s3 = mixRgb(n1_800, a2_800, 0.16);
    const s4 = mixRgb(mixRgb(n1_800, n1_700, 0.58), a2_700, 0.12);

    const on = ensureContrast(n1_50, s1, 10.5, true);
    const mut = ensureContrast(n2_200, s1, 5.5, true);
    const dim = ensureContrast(n2_300, s1, 4.6, true);

    const primary = ensureContrast(a1_200, bg, 6.2, true);
    const onPrimary = ensureContrast(a1_800, primary, 7.0, false);
    const accent = ensureContrast(a1_200, s1, 5.5, true);

    const pc = mixRgb(a1_700, bg, 0.12);
    const onPc = ensureContrast(a1_100, pc, 7.0, true);
    const sec = mixRgb(a2_700, n2_800, 0.28);
    const onSec = ensureContrast(a2_100, sec, 7.0, true);

    const vars: Record<DynamicColorProp, string> = {
      "--p-canvas": toHex(canvas),
      "--p-bg": toHex(bg),
      "--p-s1": toHex(s1),
      "--p-s2": toHex(s2),
      "--p-s3": toHex(s3),
      "--p-s4": toHex(s4),
      "--p-on": toHex(on),
      "--p-mut": toHex(mut),
      "--p-dim": toHex(dim),
      "--p-primary": toHex(primary),
      "--p-on-primary": toHex(onPrimary),
      "--p-accent": toHex(accent),
      "--p-pc": toHex(pc),
      "--p-on-pc": toHex(onPc),
      "--p-sec": toHex(sec),
      "--p-on-sec": toHex(onSec),
      "--p-glow": rgba(accent, 0.24),
      "--p-hover": rgba(on, 0.08),
      "--p-tint": rgba(accent, 0.18),
      "--ios-edge": rgba(n2_200, 0.17),
      "--ios-highlight": rgba(n1_50, 0.14),
      "--glass-bg": rgba(s1, 0.80),
      "--glass-bg-strong": rgba(s1, 0.94),
      "--ios-glass": toHex(s1),
      "--ios-glass-solid": toHex(bg),
      "--ios-selected": toHex(primary),
      "--motion-ink": toHex(primary),
      "--motion-on-ink": toHex(onPrimary),
      "--motion-paper": toHex(bg),
      "--motion-paper-2": toHex(s3),
      "--motion-accent": toHex(accent),
      "--dyn-nav-bg": rgba(s1, 0.82),
      "--dyn-nav-drop-bg": rgba(pc, 0.88),
      "--dyn-nav-drop-border": rgba(primary, 0.34),
      "--dyn-nav-item": rgba(on, 0.72),
      "--dyn-nav-item-active": toHex(onPc),
      "--dyn-nav-glow": rgba(primary, 0.22),
      "--dyn-dialog-bg": rgba(bg, 0.95),
      ...videoVars,
    };
    return { vars, themeColor: toHex(canvas) };
  }

  const canvas = mixRgb(mixRgb(n1_100, n1_50, 0.42), a1_100, 0.08);
  const bg = mixRgb(mixRgb(n1_50, n2_50, 0.48), a1_50, 0.08);
  const s1 = mixRgb(n1_10, a1_10, 0.16);
  const s2 = mixRgb(mixRgb(n1_50, n1_10, 0.45), a1_50, 0.08);
  const s3 = mixRgb(mixRgb(n1_100, n2_100, 0.50), a1_100, 0.10);
  const s4 = mixRgb(n2_200, n1_200, 0.50);

  const on = ensureContrast(n1_900, bg, 10.5, false);
  const mut = ensureContrast(n2_700, bg, 5.5, false);
  const dim = ensureContrast(n2_600, bg, 4.6, false);

  const primaryOnBg = ensureContrast(a1_600, bg, 4.8, false);
  const primary = ensureContrast(primaryOnBg, WHITE, 4.8, false);
  const onPrimary = ensureContrast(n1_0, primary, 4.8, true);
  const accent = ensureContrast(a1_600, s1, 4.8, false);

  const pc = mixRgb(a1_100, WHITE, 0.06);
  const onPc = ensureContrast(a1_900, pc, 7.0, false);
  const sec = mixRgb(a2_100, n2_50, 0.18);
  const onSec = ensureContrast(a2_900, sec, 7.0, false);

  const vars: Record<DynamicColorProp, string> = {
    "--p-canvas": toHex(canvas),
    "--p-bg": toHex(bg),
    "--p-s1": toHex(s1),
    "--p-s2": toHex(s2),
    "--p-s3": toHex(s3),
    "--p-s4": toHex(s4),
    "--p-on": toHex(on),
    "--p-mut": toHex(mut),
    "--p-dim": toHex(dim),
    "--p-primary": toHex(primary),
    "--p-on-primary": toHex(onPrimary),
    "--p-accent": toHex(accent),
    "--p-pc": toHex(pc),
    "--p-on-pc": toHex(onPc),
    "--p-sec": toHex(sec),
    "--p-on-sec": toHex(onSec),
    "--p-glow": rgba(accent, 0.20),
    "--p-hover": rgba(on, 0.06),
    "--p-tint": rgba(accent, 0.15),
    "--ios-edge": rgba(n2_700, 0.16),
    "--ios-highlight": rgba(n1_0, 0.92),
    "--glass-bg": rgba(s1, 0.84),
    "--glass-bg-strong": rgba(s1, 0.95),
    "--ios-glass": rgba(s1, 0.80),
    "--ios-glass-solid": toHex(bg),
    "--ios-selected": rgba(s1, 0.82),
    "--motion-ink": toHex(primary),
    "--motion-on-ink": toHex(onPrimary),
    "--motion-paper": toHex(bg),
    "--motion-paper-2": toHex(s3),
    "--motion-accent": toHex(accent),
    "--dyn-nav-bg": rgba(s1, 0.84),
    "--dyn-nav-drop-bg": rgba(pc, 0.92),
    "--dyn-nav-drop-border": rgba(primary, 0.22),
    "--dyn-nav-item": rgba(on, 0.68),
    "--dyn-nav-item-active": toHex(onPc),
    "--dyn-nav-glow": rgba(primary, 0.16),
    "--dyn-dialog-bg": rgba(bg, 0.96),
    ...videoVars,
  };
  return { vars, themeColor: toHex(bg) };
}

function updateSnapshotAndNotify(): void {
  const nextSupported = Boolean(currentPalette?.supported) && !isTvEdition();
  if (snapshot.supported === nextSupported && snapshot.enabled === currentEnabled) return;
  snapshot = { supported: nextSupported, enabled: currentEnabled };
  listeners.forEach((fn) => fn());
}

function currentDomTheme(): DynamicColorTheme {
  if (lastResolvedTheme) return lastResolvedTheme;
  if (typeof document !== "undefined" && document.documentElement.classList.contains("theme-light")) {
    return "light";
  }
  return "dark";
}

function acceptPalettePayload(raw: unknown): boolean {
  if (isTvEdition()) return false;
  const parsed = parsePalette(raw);
  const sig = parsed ? JSON.stringify(parsed) : "";
  if (sig === currentPaletteSignature) return false;
  currentPalette = parsed;
  currentPaletteSignature = sig;
  updateSnapshotAndNotify();
  applyDynamicColor(currentDomTheme());
  return true;
}

function pullPaletteFromNative(): void {
  if (typeof window === "undefined" || isTvEdition()) return;
  const win = window as DynamicColorWindow;
  if (win.__HG_DYNAMIC_COLOR__ !== undefined) {
    acceptPalettePayload(win.__HG_DYNAMIC_COLOR__);
    if (currentPalette) return;
  }
  const bridge = win.__HG_ANDROID__;
  if (typeof bridge?.getDynamicColorPalette === "function") {
    try {
      const raw = bridge.getDynamicColorPalette();
      acceptPalettePayload(raw);
    } catch { /* ignore */ }
  }
}

export function resolveThemeColorMeta(theme: DynamicColorTheme): string {
  if (!isTvEdition() && currentEnabled && currentPalette) {
    return computeDynamicColorTokens(currentPalette, theme).themeColor;
  }
  return theme === "light" ? DEFAULT_LIGHT_META_COLOR : DEFAULT_DARK_META_COLOR;
}

export function applyDynamicColor(theme: DynamicColorTheme): void {
  lastResolvedTheme = theme;
  if (typeof document === "undefined" || isTvEdition()) return;
  const root = document.documentElement;
  const active = currentEnabled && currentPalette !== null;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');

  if (active && currentPalette) {
    const { vars, themeColor } = computeDynamicColorTokens(currentPalette, theme);
    const sig = `${theme}:${currentPaletteSignature}`;
    if (!root.classList.contains("theme-dynamic") || lastAppliedSignature !== sig) {
      root.classList.add("theme-dynamic");
      for (const prop of DYNAMIC_COLOR_PROPS) {
        root.style.setProperty(prop, vars[prop]);
      }
      lastAppliedSignature = sig;
    }
    if (meta && !root.hasAttribute("data-hg-launching")) {
      meta.content = themeColor;
    }
    return;
  }

  if (root.classList.contains("theme-dynamic") || lastAppliedSignature !== "") {
    root.classList.remove("theme-dynamic");
    for (const prop of DYNAMIC_COLOR_PROPS) {
      root.style.removeProperty(prop);
    }
    lastAppliedSignature = "";
  }
  if (meta && !root.hasAttribute("data-hg-launching")) {
    meta.content = theme === "light" ? DEFAULT_LIGHT_META_COLOR : DEFAULT_DARK_META_COLOR;
  }
}

export function initDynamicColor(): void {
  if (initialized || typeof window === "undefined" || isTvEdition()) return;
  initialized = true;
  pullPaletteFromNative();
  applyDynamicColor(currentDomTheme());

  window.addEventListener("hg:dynamic-color", (event) => {
    const detail = (event as CustomEvent).detail;
    const win = window as DynamicColorWindow;
    acceptPalettePayload(detail !== undefined ? detail : win.__HG_DYNAMIC_COLOR__);
  });

  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== STORAGE_KEYS.dynamicColor) return;
    const next = readDynamicColorEnabled();
    if (next === currentEnabled) return;
    currentEnabled = next;
    updateSnapshotAndNotify();
    applyDynamicColor(currentDomTheme());
  });

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      const win = window as DynamicColorWindow;
      const bridge = win.__HG_ANDROID__;
      if (typeof bridge?.getDynamicColorPalette === "function") {
        try {
          acceptPalettePayload(bridge.getDynamicColorPalette());
        } catch { /* ignore */ }
      }
    });
  }
}

export function isDynamicColorSupported(): boolean {
  initDynamicColor();
  if (!currentPalette) pullPaletteFromNative();
  return snapshot.supported;
}

export function getDynamicColorEnabled(): boolean {
  return currentEnabled;
}

export function setDynamicColorEnabled(enabled: boolean): void {
  initDynamicColor();
  if (!currentPalette) pullPaletteFromNative();
  const next = Boolean(enabled);
  writeDynamicColorEnabled(next);
  if (currentEnabled !== next) {
    currentEnabled = next;
    updateSnapshotAndNotify();
  }
  applyDynamicColor(currentDomTheme());
}

export function subscribeDynamicColor(listener: () => void): () => void {
  initDynamicColor();
  if (!currentPalette) pullPaletteFromNative();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDynamicColorState(): DynamicColorSnapshot {
  return useSyncExternalStore(
    subscribeDynamicColor,
    () => snapshot,
    () => snapshot,
  );
}
