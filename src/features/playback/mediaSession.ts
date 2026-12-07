import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isAndroid, isHarmony, isIos, isLinuxWebKit, LOCAL } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import {
  clearNativePipState,
  isNativePipActive,
  registerNativePipDismissHandler,
  subscribeNativePip,
  syncNativePipState,
} from "./nativePip";

export type MediaSessionActionType =
  | "play"
  | "pause"
  | "toggle"
  | "next"
  | "prev"
  | "seekTo"
  | "seekBy"
  | "stop"
  | "duck"
  | "unduck"
  | "bg_resume";

export type NativeMediaActionDetail = {
  action: MediaSessionActionType;
  positionMs?: number;
  deltaMs?: number;
};

type AndroidMediaBridge = {
  updateMediaSession?: (payloadJson: string) => void;
  clearMediaSession?: () => void;
  setBackgroundPlayActive?: (active: boolean) => void;
  requestNotificationPermission?: () => void;
};

type NativeMediaSessionState = {
  title: string;
  artist: string;
  album: string;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  playbackRate: number;
  canPrev: boolean;
  canNext: boolean;
  backgroundPlay: boolean;
  muted?: boolean;
  artworkKey: string;
  artworkBase64?: string;
};

type NativeIpcOp =
  | { kind: "sync"; state: NativeMediaSessionState }
  | { kind: "clear" };

type CapturedArtwork = {
  key: string;
  dataUrl: string;
  base64: string;
  width: number;
  height: number;
};

type OwnerHandlers = {
  getVideo: () => HTMLVideoElement | null;
  onPlay: () => void;
  onPause: () => void;
  onToggle?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onSeekTo: (seconds: number) => void;
  onStop?: () => void;
};

type OwnerState = {
  ownerId: number;
  title: string;
  artist: string;
  album: string;
  playing: boolean;
  muted: boolean;
  position: number;
  duration: number;
  playbackRate: number;
  canPrev: boolean;
  canNext: boolean;
  backgroundPlay: boolean;
  autoPip: boolean;
  bgKeepAlive: boolean;
  artwork: CapturedArtwork | null;
  handlers: OwnerHandlers;
};

const ARTWORK_MAX_DIM = 256;
const ARTWORK_RETRY_DIM = 192;
const ARTWORK_JPEG_QUALITY = 0.78;
const ARTWORK_FALLBACK_QUALITY = 0.56;
// Keep base64 well within Android's 256 KB raw decode budget and lightweight across JNI.
const ARTWORK_MAX_BASE64_CHARS = 180_000;
// iOS WebKit decodes data: URLs out-of-process for Lock Screen / Dynamic Island;
// keep payloads compact so SpringBoard XPC decode does not drop to a blank box.
const ARTWORK_IOS_MAX_DIM = 192;
const ARTWORK_IOS_RETRY_DIM = 128;
const ARTWORK_IOS_JPEG_QUALITY = 0.72;
const ARTWORK_IOS_FALLBACK_QUALITY = 0.55;
const ARTWORK_IOS_MAX_BASE64_CHARS = 48_000;
const ARTWORK_CACHE_MAX = 16;
const POSITION_SYNC_INTERVAL_MS = 1500;
const IOS_RECENT_PLAYING_WINDOW_MS = 2000;
const IOS_UNMUTE_SYNC_TIMEOUT_MS = 150;
const DEFAULT_SEEK_STEP_SECS = 10;
const JPEG_PREFIX = "data:image/jpeg;base64,";

type WebAudioSessionLike = {
  type?: string;
};

/** Align WebKit's own AudioSessionIOS (iOS 16.4+) with mute state so GPUProcess stays in sync with host AVAudioSession. */
export function syncIosWebAudioSession(muted: boolean): void {
  if (!isIos || typeof navigator === "undefined") return;
  const audioSession = (navigator as Navigator & { audioSession?: WebAudioSessionLike }).audioSession;
  if (!audioSession || typeof audioSession !== "object") return;
  const target = muted ? "ambient" : "playback";
  if (audioSession.type !== target) {
    try {
      audioSession.type = target;
    } catch { /* ignore on unsupported WebViews */ }
  }
}

let ownerSeq = 0;
let artworkKeySeq = 0;
let activeOwner: OwnerState | null = null;
let lastWebMetaDigest = "";
let lastWebHandlersDigest = "";
let lastWebPositionHadDur = false;
let lastNativeArtworkKey = "";
let lastNativeBgActive: boolean | null = null;
let lastNativeBgBridge: AndroidMediaBridge | undefined;
let lastIosSyncDigest = "";
let iosNativeSessionActive = false;
let iosPendingUnmute = false;
let iosNativeIpcTail: Promise<void> = Promise.resolve();
let lastHarmonySyncDigest = "";
let lastHarmonySyncPosMs = 0;
let lastHarmonySyncAtMs = 0;
let lastHarmonySyncPlaying = false;
let lastHarmonySyncRate = 1;
let lastPositionSyncAt = 0;
let nativeListenerBound = false;
let tauriListenerBound = false;
let nativeIpcRunning = false;
let pendingNativeIpcOp: NativeIpcOp | null = null;
let pendingNativeArtwork: { key: string; base64: string } | null = null;

const artworkCache = new Map<string, CapturedArtwork>();
const duckedVolumes = new WeakMap<HTMLVideoElement, number>();
const videoPlayWantedGetters = new WeakMap<HTMLVideoElement, () => boolean>();

/** Register a playback-intent reader for a `<video>` element so mobile background audio guards respect explicit pauses. */
export function registerVideoPlayWanted(video: HTMLVideoElement | null, getter: () => boolean): () => void {
  if (!video) return () => {};
  videoPlayWantedGetters.set(video, getter);
  return () => {
    if (videoPlayWantedGetters.get(video) === getter) videoPlayWantedGetters.delete(video);
  };
}

function isVideoPlayWanted(video: HTMLVideoElement | null): boolean {
  if (!video) return false;
  const getter = videoPlayWantedGetters.get(video);
  return getter ? Boolean(getter()) : false;
}

type TauriInternalsLike = {
  invoke?: unknown;
  transformCallback?: unknown;
};

function getTauriInternals(): TauriInternalsLike | undefined {
  if (typeof window === "undefined") return undefined;
  const raw = (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  return raw && typeof raw === "object" ? (raw as TauriInternalsLike) : undefined;
}

function hasTauriInvoke(): boolean {
  return typeof getTauriInternals()?.invoke === "function";
}

function hasTauriEventBridge(): boolean {
  const internals = getTauriInternals();
  return typeof internals?.invoke === "function" && typeof internals?.transformCallback === "function";
}

function getAndroidBridge(): AndroidMediaBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { __HG_ANDROID__?: AndroidMediaBridge }).__HG_ANDROID__;
}

/** Prompt Android 13+ notification permission non-blockingly when background playback is toggled on. */
export function requestAndroidNotificationPermission(): void {
  const bridge = getAndroidBridge();
  if (typeof bridge?.requestNotificationPermission !== "function") return;
  try {
    // Android WebView @JavascriptInterface methods require the bridge object as `this`.
    bridge.requestNotificationPermission();
  } catch {
    /* Never block UI when permission prompt is unavailable. */
  }
}

/** True while the active media session owner is intentionally continuing playback in a hidden page. */
export function isBackgroundSessionActive(): boolean {
  return Boolean(activeOwner?.backgroundPlay && activeOwner.bgKeepAlive);
}

function sanitizeText(raw: string | undefined, maxLen: number): string {
  if (!raw) return "";
  return raw.replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function safeDuration(raw: number): number {
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function safePosition(raw: number, dur: number): number {
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return dur > 0 ? Math.min(dur, raw) : raw;
}

function safeRate(raw: number): number {
  return Number.isFinite(raw) && raw > 0 ? Math.min(16, Math.max(0.0625, raw)) : 1;
}

function isSafeLocalArtworkUrl(url: string): boolean {
  if (!url) return false;
  return url.startsWith(`${LOCAL}/img`) || url.startsWith("data:image/") || url.startsWith("blob:");
}

function putArtworkCache(cacheKey: string, value: CapturedArtwork): void {
  artworkCache.delete(cacheKey);
  artworkCache.set(cacheKey, value);
  while (artworkCache.size > ARTWORK_CACHE_MAX) {
    const oldest = artworkCache.keys().next().value;
    if (oldest === undefined) break;
    artworkCache.delete(oldest);
  }
}

const FRAME_ARTWORK_COOLDOWN_MS = 3000;
const FRAME_ARTWORK_MAX_ATTEMPTS = 2;

type FrameCaptureResult = {
  art: CapturedArtwork | null;
  tainted: boolean;
};

function drawBoundedJpegChecked(
  source: CanvasImageSource,
  naturalW: number,
  naturalH: number,
  maxDim: number,
  quality: number,
  maxBase64Chars: number,
): FrameCaptureResult {
  if (typeof document === "undefined" || naturalW <= 0 || naturalH <= 0) {
    return { art: null, tainted: false };
  }
  const scale = Math.min(1, maxDim / Math.max(naturalW, naturalH));
  const width = Math.max(1, Math.round(naturalW * scale));
  const height = Math.max(1, Math.round(naturalH * scale));
  try {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return { art: null, tainted: false };
    ctx.drawImage(source, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    if (!dataUrl.startsWith(JPEG_PREFIX)) return { art: null, tainted: false };
    const base64 = dataUrl.slice(JPEG_PREFIX.length);
    if (!base64 || base64.length > maxBase64Chars) return { art: null, tainted: false };
    return { art: { key: `art-${++artworkKeySeq}`, dataUrl, base64, width, height }, tainted: false };
  } catch (err) {
    const name = err && typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name) : "";
    return { art: null, tainted: name === "SecurityError" };
  }
}

function captureCanvasArtworkChecked(source: CanvasImageSource, naturalW: number, naturalH: number): FrameCaptureResult {
  const primary = isIos
    ? drawBoundedJpegChecked(source, naturalW, naturalH, ARTWORK_IOS_MAX_DIM, ARTWORK_IOS_JPEG_QUALITY, ARTWORK_IOS_MAX_BASE64_CHARS)
    : drawBoundedJpegChecked(source, naturalW, naturalH, ARTWORK_MAX_DIM, ARTWORK_JPEG_QUALITY, ARTWORK_MAX_BASE64_CHARS);
  if (primary.art || primary.tainted) return primary;
  return isIos
    ? drawBoundedJpegChecked(source, naturalW, naturalH, ARTWORK_IOS_RETRY_DIM, ARTWORK_IOS_FALLBACK_QUALITY, ARTWORK_IOS_MAX_BASE64_CHARS)
    : drawBoundedJpegChecked(source, naturalW, naturalH, ARTWORK_RETRY_DIM, ARTWORK_FALLBACK_QUALITY, ARTWORK_MAX_BASE64_CHARS);
}

function captureCanvasArtwork(source: CanvasImageSource, naturalW: number, naturalH: number): CapturedArtwork | null {
  return captureCanvasArtworkChecked(source, naturalW, naturalH).art;
}

function findLoadedDomPoster(posterUrl: string): HTMLImageElement | null {
  if (typeof document === "undefined" || !posterUrl) return null;
  const images = document.images;
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) continue;
    if (img.currentSrc === posterUrl || img.src === posterUrl) return img;
  }
  return null;
}

function capturePosterArtwork(posterUrl: string, signal: { cancelled: boolean }): Promise<CapturedArtwork | null> {
  if (!posterUrl || !isSafeLocalArtworkUrl(posterUrl)) return Promise.resolve(null);
  const cached = artworkCache.get(posterUrl);
  if (cached) {
    putArtworkCache(posterUrl, cached);
    return Promise.resolve(cached);
  }
  const existing = findLoadedDomPoster(posterUrl);
  if (existing) {
    const captured = captureCanvasArtwork(existing, existing.naturalWidth, existing.naturalHeight);
    if (captured) {
      putArtworkCache(posterUrl, captured);
      return Promise.resolve(captured);
    }
  }
  if (typeof Image === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    const finish = (art: CapturedArtwork | null) => {
      img.onload = null;
      img.onerror = null;
      resolve(art);
    };
    img.onload = () => {
      if (signal.cancelled) {
        finish(null);
        return;
      }
      const captured = captureCanvasArtwork(img, img.naturalWidth, img.naturalHeight);
      if (captured) putArtworkCache(posterUrl, captured);
      finish(captured);
    };
    img.onerror = () => finish(null);
    img.src = posterUrl;
  });
}

function captureVideoFrameArtwork(video: HTMLVideoElement | null): FrameCaptureResult {
  // Never sample <video> into a 2D canvas on Linux WebKitGTK (DMABUF/External OES hang, #291).
  if (isLinuxWebKit || !video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return { art: null, tainted: false };
  }
  return captureCanvasArtworkChecked(video, video.videoWidth, video.videoHeight);
}

function restoreDuckedVolume(video: HTMLVideoElement | null): void {
  if (!video) return;
  const saved = duckedVolumes.get(video);
  if (saved === undefined) return;
  duckedVolumes.delete(video);
  try {
    video.volume = Math.max(0, Math.min(1, saved));
  } catch { /* ignore */ }
}

function applyDuck(video: HTMLVideoElement | null, ducked: boolean): void {
  if (!video) return;
  if (!ducked) {
    restoreDuckedVolume(video);
    return;
  }
  if (!duckedVolumes.has(video)) {
    duckedVolumes.set(video, video.volume);
  }
  const base = duckedVolumes.get(video) ?? video.volume;
  try {
    video.volume = Math.max(0, Math.min(1, base * 0.25));
  } catch { /* ignore */ }
}

function setWebActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator) || !navigator.mediaSession) return;
  try {
    navigator.mediaSession.setActionHandler(action, handler);
  } catch {
    /* Some browsers do not support every MediaSessionAction (e.g. "stop" or "seekto"). */
  }
}

function handleOwnerSeekBy(owner: OwnerState, deltaSecs: number): void {
  if (!Number.isFinite(deltaSecs)) return;
  const video = owner.handlers.getVideo();
  const cur = video && Number.isFinite(video.currentTime) ? video.currentTime : owner.position;
  const dur = safeDuration(video?.duration ?? owner.duration);
  const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, cur + deltaSecs)) : Math.max(0, cur + deltaSecs);
  owner.handlers.onSeekTo(target);
}

function handleOwnerStop(owner: OwnerState): void {
  const ownerId = owner.ownerId;
  restoreDuckedVolume(owner.handlers.getVideo());
  owner.handlers.onPause();
  owner.handlers.onStop?.();
  releaseMediaSession(ownerId);
}

function dispatchActionToActiveOwner(detail: NativeMediaActionDetail): void {
  const owner = activeOwner;
  if (!owner || !detail || typeof detail.action !== "string") return;
  try {
    switch (detail.action) {
      case "play":
        owner.handlers.onPlay();
        break;
      case "pause":
        owner.handlers.onPause();
        break;
      case "toggle":
        if (owner.handlers.onToggle) owner.handlers.onToggle();
        else if (owner.playing) owner.handlers.onPause();
        else owner.handlers.onPlay();
        break;
      case "next":
        if (owner.canNext) owner.handlers.onNext?.();
        break;
      case "prev":
        if (owner.canPrev) owner.handlers.onPrev?.();
        break;
      case "seekTo":
        if (typeof detail.positionMs === "number" && Number.isFinite(detail.positionMs) && detail.positionMs >= 0) {
          owner.handlers.onSeekTo(detail.positionMs / 1000);
        }
        break;
      case "seekBy":
        if (typeof detail.deltaMs === "number" && Number.isFinite(detail.deltaMs)) {
          handleOwnerSeekBy(owner, detail.deltaMs / 1000);
        }
        break;
      case "stop":
        handleOwnerStop(owner);
        break;
      case "duck":
        applyDuck(owner.handlers.getVideo(), true);
        break;
      case "unduck":
        applyDuck(owner.handlers.getVideo(), false);
        break;
      case "bg_resume": {
        // iOS WKWebView and Android WebView may auto-pause <video> upon backgrounding/onPause.
        // Only resume when opt-in backgroundPlay is active, the page is hidden, and explicit play intent
        // is still true (never override an explicit user pause).
        const video = owner.handlers.getVideo();
        if (
          (isIos || isAndroid)
          && owner.backgroundPlay
          && owner.bgKeepAlive
          && typeof document !== "undefined"
          && document.hidden
          && video
          && video.paused
          && !video.ended
          && !(isIos && (video.muted || video.volume === 0))
          && isVideoPlayWanted(video)
        ) {
          owner.handlers.onPlay();
        }
        break;
      }
      default:
        break;
    }
  } catch {
    /* Isolate external media action failures from playback loop. */
  }
}

function ensureNativeEventListener(): void {
  if (typeof window === "undefined") return;
  if (!nativeListenerBound) {
    nativeListenerBound = true;
    window.addEventListener("hg:media-action", (event: Event) => {
      const detail = (event as CustomEvent<NativeMediaActionDetail | undefined>).detail;
      if (detail) dispatchActionToActiveOwner(detail);
    });
    registerNativePipDismissHandler(() => {
      const owner = activeOwner;
      if (!owner) {
        clearNativePipState();
        return;
      }
      const video = owner.handlers.getVideo();
      const isPlaying = video
        ? ((!video.paused || (isAndroid && isVideoPlayWanted(video))) && !video.ended)
        : Boolean(owner.playing);
      if (owner.backgroundPlay && isPlaying) {
        owner.bgKeepAlive = true;
        publishOwner(owner, true);
        return;
      }
      handleOwnerStop(owner);
    });
  }
  if (!tauriListenerBound && hasTauriEventBridge()) {
    tauriListenerBound = true;
    try {
      void listen<NativeMediaActionDetail>("hg:media-action", (event) => {
        if (event.payload) dispatchActionToActiveOwner(event.payload);
      }).catch(() => {
        tauriListenerBound = false;
      });
    } catch {
      tauriListenerBound = false;
    }
  }
}

function flushNativeIpcQueue(): void {
  if (nativeIpcRunning) return;
  const next = pendingNativeIpcOp;
  if (!next) return;
  pendingNativeIpcOp = null;
  if (next.kind === "sync" && next.state.artworkBase64 && pendingNativeArtwork?.key === next.state.artworkKey) {
    pendingNativeArtwork = null;
  }
  nativeIpcRunning = true;
  try {
    const req = next.kind === "clear"
      ? invoke("clear_native_media_session")
      : invoke("sync_native_media_session", { state: next.state });
    void Promise.resolve(req)
      .catch(() => {})
      .finally(() => {
        nativeIpcRunning = false;
        flushNativeIpcQueue();
      });
  } catch {
    nativeIpcRunning = false;
    flushNativeIpcQueue();
  }
}

function queueNativeIpcSync(state: NativeMediaSessionState): void {
  if (state.artworkKey && state.artworkBase64) {
    pendingNativeArtwork = { key: state.artworkKey, base64: state.artworkBase64 };
  } else if (state.artworkKey && pendingNativeArtwork?.key === state.artworkKey) {
    state.artworkBase64 = pendingNativeArtwork.base64;
  } else if (!state.artworkKey || (pendingNativeArtwork && pendingNativeArtwork.key !== state.artworkKey)) {
    pendingNativeArtwork = null;
  }
  pendingNativeIpcOp = { kind: "sync", state };
  flushNativeIpcQueue();
}

function queueNativeIpcClear(): void {
  pendingNativeArtwork = null;
  pendingNativeIpcOp = { kind: "clear" };
  flushNativeIpcQueue();
}

function syncNativeBgActive(active: boolean): void {
  const bridge = getAndroidBridge();
  if (typeof bridge?.setBackgroundPlayActive !== "function") return;
  if (lastNativeBgActive === active && lastNativeBgBridge === bridge) return;
  try {
    // Android WebView @JavascriptInterface methods require the bridge object as `this`.
    bridge.setBackgroundPlayActive(active);
    lastNativeBgActive = active;
    lastNativeBgBridge = bridge;
  } catch { /* ignore */ }
}

function syncWebSession(owner: OwnerState, syncPosition: boolean): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator) || !navigator.mediaSession) return;
  const ms = navigator.mediaSession;
  const artKey = owner.artwork?.key ?? "";
  const metaDigest = `${owner.title}\0${owner.artist}\0${owner.album}\0${artKey}`;
  if (metaDigest !== lastWebMetaDigest) {
    lastWebMetaDigest = metaDigest;
    if (typeof MediaMetadata !== "undefined") {
      try {
        ms.metadata = new MediaMetadata({
          title: owner.title,
          artist: owner.artist,
          album: owner.album,
          artwork: owner.artwork
            ? [{ src: owner.artwork.dataUrl, sizes: `${owner.artwork.width}x${owner.artwork.height}`, type: "image/jpeg" }]
            : [],
        });
      } catch { /* ignore */ }
    }
  }
  const suppressIosMuted = isIos && owner.muted;
  syncIosWebAudioSession(owner.muted);
  try {
    ms.playbackState = suppressIosMuted ? "none" : (owner.playing ? "playing" : "paused");
  } catch { /* ignore */ }

  const handlersDigest = `${owner.canPrev ? 1 : 0}:${owner.canNext ? 1 : 0}`;
  if (handlersDigest !== lastWebHandlersDigest) {
    lastWebHandlersDigest = handlersDigest;
    setWebActionHandler("play", () => activeOwner?.handlers.onPlay());
    setWebActionHandler("pause", () => activeOwner?.handlers.onPause());
    setWebActionHandler("previoustrack", owner.canPrev ? () => {
      if (activeOwner?.canPrev) activeOwner.handlers.onPrev?.();
    } : null);
    setWebActionHandler("nexttrack", owner.canNext ? () => {
      if (activeOwner?.canNext) activeOwner.handlers.onNext?.();
    } : null);
    setWebActionHandler("seekbackward", (details) => {
      if (!activeOwner) return;
      const offset = typeof details?.seekOffset === "number" && Number.isFinite(details.seekOffset) && details.seekOffset > 0
        ? details.seekOffset
        : DEFAULT_SEEK_STEP_SECS;
      handleOwnerSeekBy(activeOwner, -offset);
    });
    setWebActionHandler("seekforward", (details) => {
      if (!activeOwner) return;
      const offset = typeof details?.seekOffset === "number" && Number.isFinite(details.seekOffset) && details.seekOffset > 0
        ? details.seekOffset
        : DEFAULT_SEEK_STEP_SECS;
      handleOwnerSeekBy(activeOwner, offset);
    });
    setWebActionHandler("seekto", (details) => {
      if (!activeOwner || typeof details?.seekTime !== "number" || !Number.isFinite(details.seekTime)) return;
      const dur = safeDuration(activeOwner.handlers.getVideo()?.duration ?? activeOwner.duration);
      const target = dur > 0 ? Math.max(0, Math.min(dur - 0.15, details.seekTime)) : Math.max(0, details.seekTime);
      activeOwner.handlers.onSeekTo(target);
    });
    setWebActionHandler("stop", () => {
      if (activeOwner) handleOwnerStop(activeOwner);
    });
  }

  if (syncPosition && typeof ms.setPositionState === "function") {
    const dur = safeDuration(owner.duration);
    if (!suppressIosMuted && dur > 0) {
      try {
        ms.setPositionState({
          duration: dur,
          position: safePosition(owner.position, dur),
          playbackRate: safeRate(owner.playbackRate),
        });
        lastWebPositionHadDur = true;
      } catch { /* ignore */ }
    } else if (lastWebPositionHadDur) {
      try {
        ms.setPositionState();
      } catch { /* ignore */ }
      lastWebPositionHadDur = false;
    }
  }
}

function enqueueIosNativeIpc(run: () => Promise<unknown>): Promise<void> {
  const next = iosNativeIpcTail.then(() => {
    try {
      return Promise.resolve(run()).then(() => undefined, () => undefined);
    } catch {
      return undefined;
    }
  });
  iosNativeIpcTail = next;
  return next;
}

/** Clear the pending iOS unmute flag once `video.muted = false` has been applied or cancelled. */
export function finishIosUnmute(): void {
  iosPendingUnmute = false;
}

/**
 * Pre-activate iOS AVAudioSession as exclusive Playback BEFORE clearing `video.muted`,
 * so native category/active transitions complete before WebKit.GPU starts unmuted audio.
 */
export async function prepareIosUnmute(backgroundPlay: boolean): Promise<void> {
  if (!isIos) return;
  iosPendingUnmute = true;
  syncIosWebAudioSession(false);
  if (!hasTauriInvoke()) return;
  const owner = activeOwner;
  const bg = owner ? owner.backgroundPlay : backgroundPlay;
  const iosDigest = `1:${bg ? 1 : 0}:0`;
  let waitTask: Promise<void>;
  if (iosDigest === lastIosSyncDigest && iosNativeSessionActive) {
    waitTask = iosNativeIpcTail;
  } else {
    lastIosSyncDigest = iosDigest;
    iosNativeSessionActive = true;
    const dur = owner ? safeDuration(owner.duration) : 0;
    const pos = owner ? safePosition(owner.position, dur) : 0;
    const payload: NativeMediaSessionState = {
      title: owner?.title || "HGhubX",
      artist: owner?.artist || "",
      album: owner?.album || "HGhubX",
      playing: true,
      positionMs: Math.round(pos * 1000),
      durationMs: Math.round(dur * 1000),
      playbackRate: owner ? safeRate(owner.playbackRate) : 1,
      canPrev: owner?.canPrev ?? false,
      canNext: owner?.canNext ?? false,
      backgroundPlay: bg,
      muted: false,
      artworkKey: owner?.artwork?.key ?? "",
      artworkBase64: undefined,
    };
    waitTask = enqueueIosNativeIpc(() => invoke("sync_native_media_session", { state: payload }));
  }
  await Promise.race([
    waitTask,
    new Promise<void>((resolve) => {
      if (typeof window !== "undefined") window.setTimeout(resolve, IOS_UNMUTE_SYNC_TIMEOUT_MS);
      else resolve();
    }),
  ]);
}

function syncNativeSession(owner: OwnerState, immediate: boolean): void {
  if (isIos && hasTauriInvoke()) {
    // iOS Control Center / Lockscreen / Dynamic Island read metadata, artwork, and position
    // from Web navigator.mediaSession; only sync (playing, backgroundPlay, muted) transitions to
    // native AVAudioSession so 1.5s position ticks never spam IPC.
    const iosDigest = `${owner.playing ? 1 : 0}:${owner.backgroundPlay ? 1 : 0}:${owner.muted ? 1 : 0}`;
    if (iosDigest !== lastIosSyncDigest) {
      lastIosSyncDigest = iosDigest;
      iosNativeSessionActive = true;
      const dur = safeDuration(owner.duration);
      const pos = safePosition(owner.position, dur);
      const payload: NativeMediaSessionState = {
        title: owner.title,
        artist: owner.artist,
        album: owner.album,
        playing: owner.playing,
        positionMs: Math.round(pos * 1000),
        durationMs: Math.round(dur * 1000),
        playbackRate: safeRate(owner.playbackRate),
        canPrev: owner.canPrev,
        canNext: owner.canNext,
        backgroundPlay: owner.backgroundPlay,
        muted: owner.muted,
        artworkKey: owner.artwork?.key ?? "",
        artworkBase64: undefined,
      };
      void enqueueIosNativeIpc(() => invoke("sync_native_media_session", { state: payload }));
    }
  }

  const bridge = getAndroidBridge();
  const video = owner.handlers.getVideo();
  const playWanted = Boolean(video && !video.ended && isVideoPlayWanted(video));
  const bgActive = owner.backgroundPlay && (owner.playing || owner.bgKeepAlive || playWanted);
  syncNativeBgActive(bgActive);
  const hasAndroidBridge = typeof bridge?.updateMediaSession === "function";
  const useHarmonyIpc = !hasAndroidBridge && isHarmony && hasTauriInvoke();
  if (!hasAndroidBridge && !useHarmonyIpc) return;

  const artKey = owner.artwork?.key ?? "";
  const sendArtwork = Boolean(artKey && artKey !== lastNativeArtworkKey && owner.artwork?.base64);
  const dur = safeDuration(owner.duration);
  const pos = safePosition(owner.position, dur);
  const baseState: NativeMediaSessionState = {
    title: owner.title,
    artist: owner.artist,
    album: owner.album,
    playing: owner.playing,
    positionMs: Math.round(pos * 1000),
    durationMs: Math.round(dur * 1000),
    playbackRate: safeRate(owner.playbackRate),
    canPrev: owner.canPrev,
    canNext: owner.canNext,
    backgroundPlay: owner.backgroundPlay,
    artworkKey: artKey,
  };
  if (sendArtwork && owner.artwork) {
    baseState.artworkBase64 = owner.artwork.base64;
  }

  if (hasAndroidBridge && bridge?.updateMediaSession) {
    const payload: Record<string, unknown> = {
      ...baseState,
      labels: {
        channel: sanitizeText(tr("feed.playbackControls"), 64),
        play: sanitizeText(tr("common.play"), 32),
        pause: sanitizeText(tr("common.pause"), 32),
        next: sanitizeText(tr("feed.next"), 32),
        prev: sanitizeText(tr("feed.previous"), 32),
      },
    };
    try {
      bridge.updateMediaSession(JSON.stringify(payload));
      lastNativeArtworkKey = artKey;
    } catch { /* ignore */ }
    return;
  }

  if (useHarmonyIpc) {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const posMs = baseState.positionMs;
    const rate = baseState.playbackRate;
    const harmonyDigest = `${baseState.title}\0${baseState.artist}\0${baseState.album}\0${baseState.playing ? 1 : 0}\0${baseState.durationMs}\0${rate}\0${baseState.canPrev ? 1 : 0}\0${baseState.canNext ? 1 : 0}\0${baseState.backgroundPlay ? 1 : 0}\0${artKey}`;
    const expectedPosMs = lastHarmonySyncPlaying
      ? lastHarmonySyncPosMs + Math.max(0, now - lastHarmonySyncAtMs) * lastHarmonySyncRate
      : lastHarmonySyncPosMs;
    const driftThresholdMs = immediate ? 500 : 2000;
    const positionDrifted = Math.abs(posMs - expectedPosMs) >= driftThresholdMs;
    if (harmonyDigest !== lastHarmonySyncDigest || positionDrifted) {
      lastHarmonySyncDigest = harmonyDigest;
      lastHarmonySyncPosMs = posMs;
      lastHarmonySyncAtMs = now;
      lastHarmonySyncPlaying = baseState.playing;
      lastHarmonySyncRate = rate;
      lastNativeArtworkKey = artKey;
      queueNativeIpcSync(baseState);
    }
  }
}

function syncOwnerNativePip(owner: OwnerState): void {
  syncNativePipState({
    enabled: owner.autoPip,
    playing: owner.playing,
    canPrev: owner.canPrev,
    canNext: owner.canNext,
    video: owner.handlers.getVideo(),
    labels: {
      play: sanitizeText(tr("common.play"), 32),
      pause: sanitizeText(tr("common.pause"), 32),
      prev: sanitizeText(tr("feed.previous"), 32),
      next: sanitizeText(tr("feed.next"), 32),
    },
  });
}

function publishOwner(owner: OwnerState, immediate: boolean): void {
  if (activeOwner?.ownerId !== owner.ownerId) return;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (!immediate && now - lastPositionSyncAt < POSITION_SYNC_INTERVAL_MS) return;
  lastPositionSyncAt = now;
  syncWebSession(owner, true);
  syncNativeSession(owner, immediate);
  syncOwnerNativePip(owner);
}

function releaseMediaSession(ownerId: number): void {
  if (activeOwner?.ownerId !== ownerId) return;
  restoreDuckedVolume(activeOwner.handlers.getVideo());
  activeOwner = null;
  lastWebMetaDigest = "";
  lastWebHandlersDigest = "";
  lastWebPositionHadDur = false;
  lastNativeArtworkKey = "";
  lastPositionSyncAt = 0;

  if (typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession) {
    const ms = navigator.mediaSession;
    try { ms.playbackState = "none"; } catch { /* ignore */ }
    try { ms.metadata = null; } catch { /* ignore */ }
    try { ms.setPositionState?.(); } catch { /* ignore */ }
    const actions: MediaSessionAction[] = [
      "play", "pause", "previoustrack", "nexttrack", "seekbackward", "seekforward", "seekto", "stop",
    ];
    for (const action of actions) setWebActionHandler(action, null);
  }

  const bridge = getAndroidBridge();
  try { bridge?.clearMediaSession?.(); } catch { /* ignore */ }
  lastNativeBgActive = null;
  lastNativeBgBridge = undefined;
  syncNativeBgActive(false);
  const hadIosSession = iosNativeSessionActive;
  iosNativeSessionActive = false;
  iosPendingUnmute = false;
  lastIosSyncDigest = "";
  lastHarmonySyncDigest = "";
  lastHarmonySyncPosMs = 0;
  lastHarmonySyncAtMs = 0;
  lastHarmonySyncPlaying = false;
  lastHarmonySyncRate = 1;
  syncIosWebAudioSession(true);
  if (isIos && hadIosSession && hasTauriInvoke()) {
    void enqueueIosNativeIpc(() => invoke("clear_native_media_session"));
  }
  if (isHarmony && hasTauriInvoke()) {
    queueNativeIpcClear();
  }
  clearNativePipState();
}

export type UseMediaSessionOptions = {
  /** True only when this player is active and has playable media. */
  active: boolean;
  getVideo: () => HTMLVideoElement | null;
  backgroundPlay: boolean;
  autoPip?: boolean;
  title: string;
  artist?: string;
  album?: string;
  posterUrl?: string;
  /** Changes on item/episode/segment switch to refresh metadata & artwork cleanly. */
  mediaKey: string;
  playing?: boolean;
  muted?: boolean;
  duration?: number;
  playbackRate?: number;
  canPrev?: boolean;
  canNext?: boolean;
  onPlay: () => void;
  onPause: () => void;
  onToggle?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onSeekTo: (seconds: number) => void;
  onStop?: () => void;
};

/**
 * Bind an active player to standard Web MediaSession and native platform bridges
 * (Android `MediaPlaybackService` via `__HG_ANDROID__`, iOS `AVAudioSession` and
 * HarmonyOS `@kit.AVSessionKit` via Tauri `sync_native_media_session` /
 * `clear_native_media_session` & `hg:media-action`) with strict single-owner token guards.
 */
export function useMediaSession(options: UseMediaSessionOptions): void {
  const locale = useLocale();
  const ownerIdRef = useRef<number>(0);
  if (!ownerIdRef.current) ownerIdRef.current = ++ownerSeq;
  const ownerId = ownerIdRef.current;

  const [docHidden, setDocHidden] = useState(() => typeof document !== "undefined" && document.hidden);
  const [nativePip, setNativePip] = useState(isNativePipActive);
  const [bgKeepAlive, setBgKeepAlive] = useState(false);
  const bgKeepAliveRef = useRef(false);
  const stoppedHiddenRef = useRef(false);
  const recentPlayingAtRef = useRef(0);
  const artworkRef = useRef<{
    mediaKey: string;
    posterUrl: string;
    art: CapturedArtwork | null;
    fromPoster: boolean;
    posterPending: boolean;
    frameAttempts: number;
    lastFrameAttemptAt: number;
    frameBlocked: boolean;
  }>({
    mediaKey: "",
    posterUrl: "",
    art: null,
    fromPoster: false,
    posterPending: false,
    frameAttempts: 0,
    lastFrameAttemptAt: 0,
    frameBlocked: false,
  });

  const tryCaptureVideoFrame = (video: HTMLVideoElement | null, mediaKey: string): CapturedArtwork | null => {
    const state = artworkRef.current;
    if (
      isLinuxWebKit
      || state.art
      || state.mediaKey !== mediaKey
      || state.posterPending
      || state.frameBlocked
      || state.frameAttempts >= FRAME_ARTWORK_MAX_ATTEMPTS
      || !video
      || video.readyState < 2
      || video.videoWidth <= 0
      || video.videoHeight <= 0
    ) {
      return null;
    }
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (state.lastFrameAttemptAt > 0 && now - state.lastFrameAttemptAt < FRAME_ARTWORK_COOLDOWN_MS) {
      return null;
    }
    state.lastFrameAttemptAt = now;
    state.frameAttempts += 1;
    const { art, tainted } = captureVideoFrameArtwork(video);
    if (art) {
      state.art = art;
      state.fromPoster = false;
      return art;
    }
    if (tainted || state.frameAttempts >= FRAME_ARTWORK_MAX_ATTEMPTS) {
      state.frameBlocked = true;
    }
    return null;
  };

  const latest = useRef(options);
  latest.current = options;

  // Keep MediaSession ownership aligned across native Android PiP enter/exit/dismiss transitions.
  useEffect(() => subscribeNativePip(({ active: pipActive, dismissed }) => {
    setNativePip(pipActive);
    if (!pipActive && dismissed) {
      const cur = latest.current;
      const video = cur.getVideo();
      const isPlaying = video
        ? ((!video.paused || (isAndroid && isVideoPlayWanted(video))) && !video.ended)
        : Boolean(cur.playing);
      if (cur.backgroundPlay && cur.active && isPlaying) {
        bgKeepAliveRef.current = true;
        setBgKeepAlive(true);
      } else {
        stoppedHiddenRef.current = true;
        bgKeepAliveRef.current = false;
        setBgKeepAlive(false);
      }
    }
  }), []);

  // Track hidden transitions so MediaSession clears when suspended (backgroundPlay OFF)
  // and stays alive when backgroundPlay is ON for an active playback session.
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const onVisibility = () => {
      const hidden = document.hidden;
      if (hidden) {
        const cur = latest.current;
        const video = cur.getVideo();
        const inPip = (!!video && document.pictureInPictureElement === video) || (isNativePipActive() && cur.active);
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        const recentSystemPause = (isIos || isAndroid)
          && Boolean(video && video.paused && !video.ended && isVideoPlayWanted(video))
          && recentPlayingAtRef.current > 0
          && now - recentPlayingAtRef.current <= IOS_RECENT_PLAYING_WINDOW_MS;
        const isPlaying = Boolean(cur.playing || (video && !video.paused && !video.ended) || recentSystemPause);
        const isMuted = video ? Boolean(video.muted || video.volume === 0) : Boolean(cur.muted);
        const keep = cur.active && (inPip || (cur.backgroundPlay && isPlaying && !(isIos && isMuted)));
        bgKeepAliveRef.current = keep && cur.backgroundPlay;
        if (activeOwner?.ownerId === ownerId) {
          activeOwner.bgKeepAlive = bgKeepAliveRef.current;
        }
        if (bgKeepAliveRef.current) {
          syncNativeBgActive(true);
        }
        setBgKeepAlive(bgKeepAliveRef.current);
        if (!keep) releaseMediaSession(ownerId);
        setDocHidden(true);
      } else {
        bgKeepAliveRef.current = false;
        stoppedHiddenRef.current = false;
        if (activeOwner?.ownerId === ownerId) {
          activeOwner.bgKeepAlive = false;
        }
        setBgKeepAlive(false);
        setDocHidden(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [ownerId]);

  const videoEl = options.getVideo();
  if (options.playing && !docHidden && stoppedHiddenRef.current) {
    stoppedHiddenRef.current = false;
  }
  const inPip = (typeof document !== "undefined" && !!videoEl && document.pictureInPictureElement === videoEl)
    || (nativePip && options.active);
  const sessionEnabled = options.active
    && !stoppedHiddenRef.current
    && (!docHidden || inPip || (options.backgroundPlay && bgKeepAlive));

  const buildOwnerState = (): OwnerState => {
    const cur = latest.current;
    const video = cur.getVideo();
    const dur = safeDuration(video?.duration ?? cur.duration ?? 0);
    const pos = safePosition(video?.currentTime ?? 0, dur);
    const rate = safeRate(video?.playbackRate ?? cur.playbackRate ?? 1);
    const isPlaying = video ? (!video.paused && !video.ended) : Boolean(cur.playing);
    const rawMuted = video ? Boolean(video.muted || video.volume === 0) : Boolean(cur.muted);
    const isMuted = isIos && iosPendingUnmute && !cur.muted && (!video || video.volume > 0) ? false : rawMuted;
    if (isPlaying) {
      recentPlayingAtRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
    } else if (!video || video.ended || !isVideoPlayWanted(video)) {
      recentPlayingAtRef.current = 0;
    }
    return {
      ownerId,
      title: sanitizeText(cur.title, 200) || "HGhubX",
      artist: sanitizeText(cur.artist, 120),
      album: sanitizeText(cur.album, 120) || "HGhubX",
      playing: isPlaying,
      muted: isMuted,
      position: pos,
      duration: dur,
      playbackRate: rate,
      canPrev: Boolean(cur.canPrev && cur.onPrev),
      canNext: Boolean(cur.canNext && cur.onNext),
      backgroundPlay: cur.backgroundPlay,
      autoPip: Boolean(cur.autoPip),
      bgKeepAlive: bgKeepAliveRef.current,
      artwork: artworkRef.current.mediaKey === cur.mediaKey ? artworkRef.current.art : null,
      handlers: {
        getVideo: () => latest.current.getVideo(),
        onPlay: () => latest.current.onPlay(),
        onPause: () => {
          recentPlayingAtRef.current = 0;
          latest.current.onPause();
        },
        onToggle: latest.current.onToggle ? () => latest.current.onToggle?.() : undefined,
        onPrev: latest.current.onPrev ? () => latest.current.onPrev?.() : undefined,
        onNext: latest.current.onNext ? () => latest.current.onNext?.() : undefined,
        onSeekTo: (seconds: number) => latest.current.onSeekTo(seconds),
        onStop: () => {
          recentPlayingAtRef.current = 0;
          if (typeof document !== "undefined" && document.hidden) {
            stoppedHiddenRef.current = true;
            bgKeepAliveRef.current = false;
            setBgKeepAlive(false);
          }
          latest.current.onStop?.();
        },
      },
    };
  };

  // Claim ownership and sync metadata/playback state when active or metadata changes.
  useEffect(() => {
    if (!sessionEnabled) {
      releaseMediaSession(ownerId);
      return;
    }
    ensureNativeEventListener();
    const state = buildOwnerState();
    const prevOwner = activeOwner;
    if (prevOwner && prevOwner.ownerId !== ownerId) {
      restoreDuckedVolume(prevOwner.handlers.getVideo());
      lastWebMetaDigest = "";
      lastWebHandlersDigest = "";
      lastWebPositionHadDur = false;
      lastNativeArtworkKey = "";
      lastHarmonySyncDigest = "";
      lastHarmonySyncPosMs = 0;
      lastHarmonySyncAtMs = 0;
      lastHarmonySyncPlaying = false;
      lastHarmonySyncRate = 1;
    }
    activeOwner = state;
    publishOwner(state, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    ownerId,
    sessionEnabled,
    options.mediaKey,
    options.title,
    options.artist,
    options.album,
    options.playing,
    options.muted,
    options.duration,
    options.playbackRate,
    options.canPrev,
    options.canNext,
    options.backgroundPlay,
    options.autoPip,
    nativePip,
    bgKeepAlive,
    locale,
  ]);

  // Capture bounded cover artwork (or video-frame fallback) off-band without leaking URLs.
  useEffect(() => {
    if (!sessionEnabled) return undefined;
    const posterUrl = options.posterUrl || "";
    const hasSafePoster = isSafeLocalArtworkUrl(posterUrl);
    const mediaKey = options.mediaKey;
    if (artworkRef.current.mediaKey !== mediaKey) {
      artworkRef.current = {
        mediaKey,
        posterUrl,
        art: null,
        fromPoster: false,
        posterPending: hasSafePoster,
        frameAttempts: 0,
        lastFrameAttemptAt: 0,
        frameBlocked: false,
      };
    } else if (artworkRef.current.posterUrl !== posterUrl) {
      artworkRef.current.posterUrl = posterUrl;
      if (!artworkRef.current.fromPoster) {
        artworkRef.current.posterPending = hasSafePoster;
        artworkRef.current.frameAttempts = 0;
        artworkRef.current.lastFrameAttemptAt = 0;
        artworkRef.current.frameBlocked = false;
      }
    }
    if (!hasSafePoster) {
      artworkRef.current.posterPending = false;
      if (!artworkRef.current.art) {
        const frame = tryCaptureVideoFrame(latest.current.getVideo(), mediaKey);
        if (frame && activeOwner?.ownerId === ownerId) {
          const next = buildOwnerState();
          activeOwner = next;
          publishOwner(next, true);
        }
      }
      return undefined;
    }
    const signal = { cancelled: false };
    artworkRef.current.posterPending = true;
    void capturePosterArtwork(posterUrl, signal).then((art) => {
      if (artworkRef.current.mediaKey === mediaKey && artworkRef.current.posterUrl === posterUrl) {
        artworkRef.current.posterPending = false;
      }
      if (signal.cancelled || latest.current.mediaKey !== mediaKey) return;
      if (art) {
        artworkRef.current = {
          mediaKey,
          posterUrl,
          art,
          fromPoster: true,
          posterPending: false,
          frameAttempts: 0,
          lastFrameAttemptAt: 0,
          frameBlocked: false,
        };
        if (activeOwner?.ownerId === ownerId) {
          const next = buildOwnerState();
          activeOwner = next;
          publishOwner(next, true);
        }
        return;
      }
      // Fallback to a bounded frame from the active <video> if poster is unavailable/tainted.
      if (!artworkRef.current.art) {
        const frame = tryCaptureVideoFrame(latest.current.getVideo(), mediaKey);
        if (frame && activeOwner?.ownerId === ownerId) {
          const next = buildOwnerState();
          activeOwner = next;
          publishOwner(next, true);
        }
      }
    });
    return () => {
      signal.cancelled = true;
      if (artworkRef.current.mediaKey === mediaKey && artworkRef.current.posterUrl === posterUrl) {
        artworkRef.current.posterPending = false;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId, sessionEnabled, options.mediaKey, options.posterUrl]);

  // Observe native <video> playback & clock events without forcing React re-renders.
  useEffect(() => {
    if (!sessionEnabled) return undefined;
    const video = options.getVideo();
    if (!video) return undefined;

    const sync = (immediate: boolean) => {
      if (activeOwner?.ownerId !== ownerId) return;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (!immediate && now - lastPositionSyncAt < POSITION_SYNC_INTERVAL_MS) {
        if (!video.paused && !video.ended) {
          recentPlayingAtRef.current = now;
        } else if (video.ended || !isVideoPlayWanted(video)) {
          recentPlayingAtRef.current = 0;
        }
        return;
      }
      tryCaptureVideoFrame(video, latest.current.mediaKey);
      const next = buildOwnerState();
      activeOwner = next;
      publishOwner(next, immediate);
    };

    const onImmediate = () => sync(true);
    const onTimeUpdate = () => sync(false);
    const onPipLeave = () => {
      if (typeof document !== "undefined" && document.hidden && !latest.current.backgroundPlay) {
        releaseMediaSession(ownerId);
      }
    };

    video.addEventListener("play", onImmediate);
    video.addEventListener("playing", onImmediate);
    video.addEventListener("pause", onImmediate);
    video.addEventListener("ended", onImmediate);
    video.addEventListener("seeked", onImmediate);
    video.addEventListener("ratechange", onImmediate);
    video.addEventListener("volumechange", onImmediate);
    video.addEventListener("durationchange", onImmediate);
    video.addEventListener("loadedmetadata", onImmediate);
    video.addEventListener("loadeddata", onImmediate);
    video.addEventListener("resize", onImmediate);
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("leavepictureinpicture", onPipLeave);
    return () => {
      video.removeEventListener("play", onImmediate);
      video.removeEventListener("playing", onImmediate);
      video.removeEventListener("pause", onImmediate);
      video.removeEventListener("ended", onImmediate);
      video.removeEventListener("seeked", onImmediate);
      video.removeEventListener("ratechange", onImmediate);
      video.removeEventListener("volumechange", onImmediate);
      video.removeEventListener("durationchange", onImmediate);
      video.removeEventListener("loadedmetadata", onImmediate);
      video.removeEventListener("loadeddata", onImmediate);
      video.removeEventListener("resize", onImmediate);
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("leavepictureinpicture", onPipLeave);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId, sessionEnabled, options.mediaKey, videoEl]);

  // Always release ownership cleanly on unmount.
  useEffect(() => () => releaseMediaSession(ownerId), [ownerId]);
}
