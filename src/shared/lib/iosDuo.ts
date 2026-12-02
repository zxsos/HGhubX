import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isIos } from "../api/api";

export type DuoPose =
  | "off"
  | "outer-port"
  | "outer-land"
  | "inner-open"
  | "inner-book"
  | "inner-port"
  | "inner-seated";

export type DuoBarEdge = "right" | "left" | "bottom";
export type DuoSplitMode = "none" | "side-third" | "side-half" | "seated";

export type IosDuoNativeSnapshot = {
  winW?: number;
  winH?: number;
  winX?: number;
  screenW?: number;
  screenH?: number;
  verticalBarEdge?: "left" | "right" | "none" | null;
  topInset?: number;
  bottomInset?: number;
  leftInset?: number;
  rightInset?: number;
  foldAxis?: "vertical" | "horizontal" | null;
  hingeGap?: number;
};

export type IosDuoLayout = {
  active: boolean;
  pose: DuoPose;
  barEdge: DuoBarEdge;
  splitMode: DuoSplitMode;
  dockWidth: string;
  topStageHeight: string;
  hingeGap: number;
  outerLandscapeCompressed: boolean;
  /** True when the 7.58" inner display is unfolded (open, book, portrait, or seated). */
  isInner: boolean;
};

export const OFF_DUO_LAYOUT: IosDuoLayout = {
  active: false,
  pose: "off",
  barEdge: "bottom",
  splitMode: "none",
  dockWidth: "0px",
  topStageHeight: "50%",
  hingeGap: 0,
  outerLandscapeCompressed: false,
  isInner: false,
};

type SegmentRect = {
  left: number;
  top: number;
  width: number;
  height: number;
  right?: number;
  bottom?: number;
};

type DuoWindow = Window & {
  __HG_IOS_DUO__?: IosDuoNativeSnapshot | null;
  viewport?: { segments?: readonly SegmentRect[] | null };
};

type DuoNavigator = Navigator & {
  devicePosture?: {
    type?: string;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
};

function readViewportSegments(): readonly SegmentRect[] {
  if (typeof window === "undefined") return [];
  try {
    const segs = (window as DuoWindow).viewport?.segments;
    return Array.isArray(segs) ? segs : [];
  } catch {
    return [];
  }
}

function readDevicePosture(): string | null {
  if (typeof navigator === "undefined") return null;
  try {
    return (navigator as DuoNavigator).devicePosture?.type ?? null;
  } catch {
    return null;
  }
}

function matchMediaSafe(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/**
 * Resolve iPhone Duo posture from a 3-tier chain:
 * 1) iOS native snapshot (`window.__HG_IOS_DUO__`: bounds, Split View edge, iOS 27 `verticalBarEdge`)
 * 2) WebKit Viewport Segments & Device Posture APIs (`window.viewport.segments`, media queries)
 * 3) iPhone Duo physical geometry proportions (5.36" ~3:4 outer vs 7.58" ~4:3 inner).
 * Standard slab iPhones (e.g. 390x844, aspect >= 2.0) stay `"off"`.
 */
export function resolveIosDuoLayout(enabled: boolean): IosDuoLayout {
  if (!enabled || typeof window === "undefined") return OFF_DUO_LAYOUT;
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w <= 0 || h <= 0) return OFF_DUO_LAYOUT;

  const native = (window as DuoWindow).__HG_IOS_DUO__ ?? null;
  const segments = readViewportSegments();
  const posture = readDevicePosture();

  let splitEdge: "left" | "right" | null = null;
  if (native?.verticalBarEdge === "left" || native?.verticalBarEdge === "right") {
    splitEdge = native.verticalBarEdge;
  } else if (native?.screenW && native?.winW && native.winW < native.screenW * 0.72) {
    splitEdge = (native.winX ?? 0) < native.screenW * 0.25 ? "left" : "right";
  }

  // Tier 1/2: Vertical fold segments -> Seated / Laptop flex mode (top video + bottom deck).
  const hasVertSegments = segments.length >= 2 && segments[1].top >= segments[0].top + segments[0].height - 1;
  if (hasVertSegments || matchMediaSafe("(vertical-viewport-segments: 2)") || native?.foldAxis === "horizontal") {
    const s0 = hasVertSegments ? segments[0] : null;
    const s1 = hasVertSegments ? segments[1] : null;
    const hingeGap = s0 && s1
      ? Math.max(0, Math.round(s1.top - (s0.top + s0.height)))
      : Math.max(0, Math.round(native?.hingeGap ?? 0));
    return {
      active: true,
      pose: "inner-seated",
      barEdge: "bottom",
      splitMode: "seated",
      dockWidth: "0px",
      topStageHeight: s0 ? `${Math.round(s0.height)}px` : `calc(50% - ${Math.round(hingeGap / 2)}px)`,
      hingeGap,
      outerLandscapeCompressed: false,
      isInner: true,
    };
  }

  // Tier 1/2: Horizontal fold segments -> Partially folded book pose (1/2 + 1/2 aligned to hinge).
  const hasHorizSegments = segments.length >= 2 && segments[1].left >= segments[0].left + segments[0].width - 1;
  if (
    hasHorizSegments
    || matchMediaSafe("(horizontal-viewport-segments: 2)")
    || native?.foldAxis === "vertical"
    || (posture === "folded" && w >= 700 && w > h)
  ) {
    const s0 = hasHorizSegments ? segments[0] : null;
    const s1 = hasHorizSegments ? segments[1] : null;
    const hingeGap = s0 && s1
      ? Math.max(0, Math.round(s1.left - (s0.left + s0.width)))
      : Math.max(0, Math.round(native?.hingeGap ?? 0));
    const dockWidth = s1
      ? `${Math.round(s1.width)}px`
      : `calc(50% - ${Math.round(hingeGap / 2)}px)`;
    return {
      active: true,
      pose: "inner-book",
      barEdge: splitEdge ?? "right",
      splitMode: "side-half",
      dockWidth,
      topStageHeight: "100%",
      hingeGap,
      outerLandscapeCompressed: false,
      isInner: true,
    };
  }

  // Split View multitasking sub-window on inner display: outer-edge vertical controls.
  if (splitEdge && native?.screenW && native?.winW && native.winW < native.screenW * 0.72) {
    const isLand = w > h;
    return {
      active: true,
      pose: isLand ? "outer-land" : "outer-port",
      barEdge: splitEdge,
      splitMode: "none",
      dockWidth: "0px",
      topStageHeight: "100%",
      hingeGap: 0,
      outerLandscapeCompressed: isLand,
      isInner: false,
    };
  }

  // Tier 3: Unfolded inner display landscape (~890x626 / 951x669 pt, ~4:3) -> 2/3 video + 1/3 dock.
  if (w >= 740 && h >= 500 && w > h && w / h <= 1.8) {
    return {
      active: true,
      pose: "inner-open",
      barEdge: splitEdge ?? "right",
      splitMode: "side-third",
      dockWidth: "clamp(300px, 36%, 390px)",
      topStageHeight: "100%",
      hingeGap: 0,
      outerLandscapeCompressed: false,
      isInner: true,
    };
  }

  // Tier 3: Unfolded inner display portrait (~626x890 / 669x951 pt) -> reverts to horizontal bottom bar per HIG.
  if (w >= 560 && h >= 740 && h > w && h / w <= 1.8) {
    return {
      active: true,
      pose: "inner-port",
      barEdge: "bottom",
      splitMode: "none",
      dockWidth: "0px",
      topStageHeight: "100%",
      hingeGap: 0,
      outerLandscapeCompressed: false,
      isInner: true,
    };
  }

  // Tier 3: Closed outer display portrait (~466x678 pt, wide ~3:4 passport; excludes narrow slab iPhones >= 2.0).
  if (w >= 410 && w < 560 && h >= 580 && h < 760 && h > w && h / w <= 1.65) {
    return {
      active: true,
      pose: "outer-port",
      barEdge: splitEdge ?? "right",
      splitMode: "none",
      dockWidth: "0px",
      topStageHeight: "100%",
      hingeGap: 0,
      outerLandscapeCompressed: false,
      isInner: false,
    };
  }

  // Tier 3: Closed outer display landscape (~678x466 pt) -> vertical bar compressed on right edge above camera.
  if (h >= 410 && h < 560 && w >= 580 && w < 760 && w > h && w / h <= 1.65) {
    return {
      active: true,
      pose: "outer-land",
      barEdge: splitEdge ?? "right",
      splitMode: "none",
      dockWidth: "0px",
      topStageHeight: "100%",
      hingeGap: 0,
      outerLandscapeCompressed: true,
      isInner: false,
    };
  }

  // Explicit iOS 27 native verticalBarEdge signal on unexpected dimensions.
  if (native?.verticalBarEdge === "left" || native?.verticalBarEdge === "right") {
    const isLand = w > h;
    return {
      active: true,
      pose: isLand ? "outer-land" : "outer-port",
      barEdge: native.verticalBarEdge,
      splitMode: "none",
      dockWidth: "0px",
      topStageHeight: "100%",
      hingeGap: 0,
      outerLandscapeCompressed: isLand,
      isInner: false,
    };
  }

  return OFF_DUO_LAYOUT;
}

function sameDuoLayout(a: IosDuoLayout, b: IosDuoLayout): boolean {
  return a.active === b.active
    && a.pose === b.pose
    && a.barEdge === b.barEdge
    && a.splitMode === b.splitMode
    && a.dockWidth === b.dockWidth
    && a.topStageHeight === b.topStageHeight
    && a.hingeGap === b.hingeGap
    && a.outerLandscapeCompressed === b.outerLandscapeCompressed
    && a.isInner === b.isInner;
}

let cachedEnabled = false;
let cachedLayout: IosDuoLayout = OFF_DUO_LAYOUT;
const listeners = new Set<() => void>();
let nativeSyncTimer = 0;

function syncNativeSafeAreaVars(enabled: boolean, active: boolean) {
  if (typeof document === "undefined" || !enabled || !active) return;
  const native = (window as DuoWindow).__HG_IOS_DUO__;
  if (!native) return;
  const root = document.documentElement;
  if (typeof native.topInset === "number" && Number.isFinite(native.topInset)) {
    root.style.setProperty("--native-sat", `${Math.max(0, Math.round(native.topInset))}px`);
  }
  if (typeof native.bottomInset === "number" && Number.isFinite(native.bottomInset)) {
    root.style.setProperty("--native-sab", `${Math.max(0, Math.round(native.bottomInset))}px`);
  }
  if (typeof native.leftInset === "number" && Number.isFinite(native.leftInset)) {
    root.style.setProperty("--native-sal", `${Math.max(0, Math.round(native.leftInset))}px`);
  }
  if (typeof native.rightInset === "number" && Number.isFinite(native.rightInset)) {
    root.style.setProperty("--native-sar", `${Math.max(0, Math.round(native.rightInset))}px`);
  }
}

function recomputeAndNotify(enabled: boolean, triggerNativeSync = false) {
  const next = resolveIosDuoLayout(enabled);
  if (cachedEnabled !== enabled || !sameDuoLayout(cachedLayout, next)) {
    cachedEnabled = enabled;
    cachedLayout = next;
    listeners.forEach((fn) => fn());
  }
  syncNativeSafeAreaVars(enabled, next.active);
  if (triggerNativeSync && enabled && isIos) {
    window.clearTimeout(nativeSyncTimer);
    nativeSyncTimer = window.setTimeout(() => {
      void invoke("sync_ios_layout").catch(() => {});
    }, 120);
  }
}

let activeSubscribers = 0;
let teardownGlobals: (() => void) | null = null;

function ensureGlobalListeners() {
  if (teardownGlobals || typeof window === "undefined") return;
  const onViewportChange = () => recomputeAndNotify(cachedEnabled, true);
  const onNativeMetrics = () => recomputeAndNotify(cachedEnabled, false);
  const vv = window.visualViewport;
  const mqlH = typeof window.matchMedia === "function" ? window.matchMedia("(horizontal-viewport-segments: 2)") : null;
  const mqlV = typeof window.matchMedia === "function" ? window.matchMedia("(vertical-viewport-segments: 2)") : null;
  const posture = (navigator as DuoNavigator).devicePosture;

  window.addEventListener("resize", onViewportChange);
  window.addEventListener("orientationchange", onViewportChange);
  window.addEventListener("hg:ios-duo-metrics", onNativeMetrics);
  vv?.addEventListener("resize", onViewportChange);
  mqlH?.addEventListener?.("change", onViewportChange);
  mqlV?.addEventListener?.("change", onViewportChange);
  posture?.addEventListener?.("change", onViewportChange);

  teardownGlobals = () => {
    window.clearTimeout(nativeSyncTimer);
    window.removeEventListener("resize", onViewportChange);
    window.removeEventListener("orientationchange", onViewportChange);
    window.removeEventListener("hg:ios-duo-metrics", onNativeMetrics);
    vv?.removeEventListener("resize", onViewportChange);
    mqlH?.removeEventListener?.("change", onViewportChange);
    mqlV?.removeEventListener?.("change", onViewportChange);
    posture?.removeEventListener?.("change", onViewportChange);
    teardownGlobals = null;
  };
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  activeSubscribers += 1;
  ensureGlobalListeners();
  return () => {
    listeners.delete(fn);
    activeSubscribers = Math.max(0, activeSubscribers - 1);
    if (activeSubscribers === 0) teardownGlobals?.();
  };
}

function getSnapshot(enabled: boolean): IosDuoLayout {
  if (cachedEnabled !== enabled) {
    cachedEnabled = enabled;
    cachedLayout = resolveIosDuoLayout(enabled);
  }
  return cachedLayout;
}

/** Reactive iPhone Duo posture & layout hook. Returns `OFF_DUO_LAYOUT` when disabled. */
export function useIosDuoLayout(enabled: boolean): IosDuoLayout {
  const layout = useSyncExternalStore(
    subscribe,
    () => getSnapshot(enabled),
    () => OFF_DUO_LAYOUT,
  );
  useEffect(() => {
    recomputeAndNotify(enabled, false);
  }, [enabled]);
  return layout;
}

/** Sync resolved Duo layout attributes and CSS variables onto `document.documentElement`. */
export function useIosDuoRootSync(layout: IosDuoLayout, enabled: boolean) {
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const root = document.documentElement;
    const clear = () => {
      delete root.dataset.iosDuoPose;
      delete root.dataset.iosDuoBarEdge;
      delete root.dataset.iosDuoSplit;
      root.style.removeProperty("--duo-panel-w");
      root.style.removeProperty("--duo-top-h");
      root.style.removeProperty("--duo-hinge-gap");
      root.style.removeProperty("--duo-bar-clearance");
      root.style.removeProperty("--native-sat");
      root.style.removeProperty("--native-sab");
      root.style.removeProperty("--native-sal");
      root.style.removeProperty("--native-sar");
    };
    if (!enabled || !layout.active) {
      clear();
      return undefined;
    }
    root.dataset.iosDuoPose = layout.pose;
    root.dataset.iosDuoBarEdge = layout.barEdge;
    root.dataset.iosDuoSplit = layout.splitMode;
    root.style.setProperty("--duo-panel-w", layout.dockWidth);
    root.style.setProperty("--duo-top-h", layout.topStageHeight);
    root.style.setProperty("--duo-hinge-gap", `${layout.hingeGap}px`);
    root.style.setProperty("--duo-bar-clearance", layout.barEdge === "bottom" ? "0px" : "64px");
    syncNativeSafeAreaVars(enabled, layout.active);
    return clear;
  }, [enabled, layout]);

  useEffect(() => {
    if (!enabled || !isIos) return;
    void invoke("sync_ios_layout").catch(() => {});
  }, [enabled]);
}
