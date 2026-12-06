export type NativePipEventDetail = {
  active: boolean;
  dismissed: boolean;
};

export type NativePipSyncInput = {
  enabled: boolean;
  playing: boolean;
  canPrev: boolean;
  canNext: boolean;
  video: HTMLVideoElement | null;
  labels: {
    play: string;
    pause: string;
    prev: string;
    next: string;
  };
};

type AndroidPipBridge = {
  isPipSupported?: () => boolean;
  isInPipMode?: () => boolean;
  updatePipState?: (payloadJson: string) => void;
  clearPipState?: () => void;
  enterPictureInPicture?: () => boolean;
};

type PipWindow = Window & {
  __HG_ANDROID__?: AndroidPipBridge;
  __HG_NATIVE_PIP__?: boolean;
};

const listeners = new Set<(detail: NativePipEventDetail) => void>();
const dismissHandlers = new Set<() => void>();

let listenerBound = false;
let nativePipActive = false;
let activeTargetEl: HTMLElement | null = null;
let activeTargetVideo: HTMLVideoElement | null = null;
let lastPayloadDigest = "";

function getPipWindow(): PipWindow | undefined {
  return typeof window !== "undefined" ? (window as PipWindow) : undefined;
}

function getAndroidPipBridge(): AndroidPipBridge | undefined {
  return getPipWindow()?.__HG_ANDROID__;
}

function syncRootClass(active: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("native-pip", active);
}

function resolveVideoHost(video: HTMLVideoElement | null): HTMLElement | null {
  if (!video || !video.isConnected) return null;
  return video.closest<HTMLElement>("[data-hg-video-surface]") ?? video.parentElement;
}

function setPipTargetVideo(video: HTMLVideoElement | null): void {
  const nextHost = resolveVideoHost(video);
  if (activeTargetEl && activeTargetEl !== nextHost) {
    activeTargetEl.removeAttribute("data-hg-pip-target");
  }
  if (nextHost) {
    if (nextHost.getAttribute("data-hg-pip-target") !== "1") {
      nextHost.setAttribute("data-hg-pip-target", "1");
    }
  }
  activeTargetEl = nextHost;
  activeTargetVideo = video;
}

function handleNativePipEvent(event: Event): void {
  const raw = (event as CustomEvent<Partial<NativePipEventDetail> | undefined>).detail;
  const active = Boolean(raw?.active);
  const dismissed = !active && Boolean(raw?.dismissed);
  const prevActive = nativePipActive;
  nativePipActive = active;
  const win = getPipWindow();
  if (win) win.__HG_NATIVE_PIP__ = active;
  syncRootClass(active);
  if (active && activeTargetVideo) {
    setPipTargetVideo(activeTargetVideo);
  }
  if (prevActive !== active || dismissed) {
    const detail: NativePipEventDetail = { active, dismissed };
    for (const listener of listeners) {
      try {
        listener(detail);
      } catch { /* Isolate individual listener errors from PiP transitions. */ }
    }
  }
  if (dismissed) {
    for (const handler of dismissHandlers) {
      try {
        handler();
      } catch { /* Isolate dismissal handler errors. */ }
    }
  }
}

function ensureNativePipListener(): void {
  if (listenerBound) return;
  const win = getPipWindow();
  if (!win) return;
  listenerBound = true;
  let initialActive = win.__HG_NATIVE_PIP__ === true;
  if (!initialActive) {
    try {
      initialActive = Boolean(win.__HG_ANDROID__?.isInPipMode?.());
    } catch {
      initialActive = false;
    }
  }
  nativePipActive = initialActive;
  if (initialActive) syncRootClass(true);
  win.addEventListener("hg:native-pip", handleNativePipEvent);
}

/** True only on Android 8+ devices with system Picture-in-Picture support via the native bridge. */
export function isNativePipSupported(): boolean {
  const bridge = getAndroidPipBridge();
  if (typeof bridge?.isPipSupported !== "function") return false;
  try {
    // Android WebView @JavascriptInterface methods require the bridge object as `this`.
    return Boolean(bridge.isPipSupported());
  } catch {
    return false;
  }
}

/** True while the Android activity is currently inside native Picture-in-Picture mode. */
export function isNativePipActive(): boolean {
  ensureNativePipListener();
  if (nativePipActive) return true;
  const win = getPipWindow();
  if (!win) return false;
  if (win.__HG_NATIVE_PIP__ === true) return true;
  const bridge = win.__HG_ANDROID__;
  if (typeof bridge?.isInPipMode === "function") {
    try {
      if (bridge.isInPipMode()) return true;
    } catch { /* ignore */ }
  }
  return false;
}

/** True when the given `<video>` is the active target rendered inside native Android PiP. */
export function isNativePipVideo(video: HTMLVideoElement | null): boolean {
  if (!video || !isNativePipActive()) return false;
  if (activeTargetVideo === video) return true;
  const host = resolveVideoHost(video);
  return Boolean(host && host.getAttribute("data-hg-pip-target") === "1");
}

/** Subscribe to native Android PiP enter/exit transitions. */
export function subscribeNativePip(listener: (detail: NativePipEventDetail) => void): () => void {
  ensureNativePipListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Register a coordinator callback fired when the user explicitly dismisses the PiP window. */
export function registerNativePipDismissHandler(handler: () => void): () => void {
  ensureNativePipListener();
  dismissHandlers.add(handler);
  return () => {
    dismissHandlers.delete(handler);
  };
}

function measureVideoSourceRect(video: HTMLVideoElement | null): {
  left: number;
  top: number;
  right: number;
  bottom: number;
  viewportWidth: number;
  viewportHeight: number;
} | null {
  if (!video || !video.isConnected || typeof window === "undefined") return null;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 0 || vh <= 0) return null;
  const rect = video.getBoundingClientRect();
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width < 16 || rect.height < 16) {
    return null;
  }
  let left = rect.left;
  let top = rect.top;
  let right = rect.right;
  let bottom = rect.bottom;

  // Match the visible letterboxed/pillarboxed video frame inside object-fit:contain boxes.
  const natW = video.videoWidth || 0;
  const natH = video.videoHeight || 0;
  if (natW > 0 && natH > 0) {
    const objectFit = typeof getComputedStyle === "function" ? getComputedStyle(video).objectFit : "contain";
    if (objectFit !== "cover" && objectFit !== "fill") {
      const boxRatio = rect.width / rect.height;
      const vidRatio = natW / natH;
      if (vidRatio > boxRatio) {
        const renderedH = rect.width / vidRatio;
        const insetY = (rect.height - renderedH) / 2;
        top += insetY;
        bottom -= insetY;
      } else {
        const renderedW = rect.height * vidRatio;
        const insetX = (rect.width - renderedW) / 2;
        left += insetX;
        right -= insetX;
      }
    }
  }

  const cLeft = Math.max(0, Math.min(vw, Math.round(left)));
  const cTop = Math.max(0, Math.min(vh, Math.round(top)));
  const cRight = Math.max(0, Math.min(vw, Math.round(right)));
  const cBottom = Math.max(0, Math.min(vh, Math.round(bottom)));
  if (cRight - cLeft < 16 || cBottom - cTop < 16) return null;
  return {
    left: cLeft,
    top: cTop,
    right: cRight,
    bottom: cBottom,
    viewportWidth: vw,
    viewportHeight: vh,
  };
}

/** Sync active playback owner state, DOM PiP target marker, and native Android PiP params. */
export function syncNativePipState(input: NativePipSyncInput): void {
  ensureNativePipListener();
  setPipTargetVideo(input.video);
  const bridge = getAndroidPipBridge();
  if (typeof bridge?.updatePipState !== "function") return;

  const video = input.video;
  const width = video && video.videoWidth > 0 ? Math.round(video.videoWidth) : 0;
  const height = video && video.videoHeight > 0 ? Math.round(video.videoHeight) : 0;
  const inPip = isNativePipActive();
  const rect = !inPip && input.enabled && input.playing ? measureVideoSourceRect(video) : null;

  const payload: Record<string, unknown> = {
    enabled: Boolean(input.enabled),
    playing: Boolean(input.playing),
    canPrev: Boolean(input.canPrev),
    canNext: Boolean(input.canNext),
    width,
    height,
    labels: input.labels,
  };
  if (rect) {
    payload.rectLeft = rect.left;
    payload.rectTop = rect.top;
    payload.rectRight = rect.right;
    payload.rectBottom = rect.bottom;
    payload.viewportWidth = rect.viewportWidth;
    payload.viewportHeight = rect.viewportHeight;
  }

  const json = JSON.stringify(payload);
  if (json === lastPayloadDigest) return;
  try {
    bridge.updatePipState(json);
    lastPayloadDigest = json;
  } catch { /* Never interrupt playback when native PiP params cannot be updated. */ }
}

/** Clear DOM PiP target marker and disable Android auto-enter PiP. */
export function clearNativePipState(): void {
  setPipTargetVideo(null);
  lastPayloadDigest = "";
  const bridge = getAndroidPipBridge();
  if (typeof bridge?.clearPipState !== "function") return;
  try {
    bridge.clearPipState();
  } catch { /* ignore */ }
}

/** Request immediate transition into native Android Picture-in-Picture when supported. */
export function enterNativePip(): boolean {
  ensureNativePipListener();
  const bridge = getAndroidPipBridge();
  if (typeof bridge?.enterPictureInPicture !== "function") return false;
  try {
    return Boolean(bridge.enterPictureInPicture());
  } catch {
    return false;
  }
}
