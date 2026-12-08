import { invoke } from "@tauri-apps/api/core";
import { isLinuxWebKit, LOCAL, platform, playlist } from "../../shared/api/api";
import { tr } from "../../shared/i18n";

type PlaybackSource = { engine: "hls.js" | "native"; url: string; route: string };

const DIRECT_MEDIA_EXT_RE = /\.(?:mp4|m4v|webm|mov|ogv)$/i;
const DIRECT_MEDIA_MIME_RE = /(?:^|[^a-z])video[_/](?:mp4|webm|quicktime|ogg|x-matroska)(?:$|[^a-z])/i;
const HLS_PLAYLIST_EXT_RE = /\.(?:m3u8|m3u)$/i;

/**
 * Determine whether a stream URL should bypass HLS/hls.js and play directly via
 * the local `/seg` route + native `<video>` (with byte-range support).
 */
export function isDirectMediaUrl(src: string, preferDirect = false): boolean {
  try {
    const parsed = new URL(src);
    if (parsed.href.startsWith(`${LOCAL}/`)) {
      return parsed.pathname === "/seg";
    }
    if (HLS_PLAYLIST_EXT_RE.test(parsed.pathname)) return false;
    if (DIRECT_MEDIA_EXT_RE.test(parsed.pathname)) return true;
    const mimeHint = parsed.searchParams.get("mime_type") || parsed.searchParams.get("mime") || parsed.searchParams.get("content_type");
    if (mimeHint && DIRECT_MEDIA_MIME_RE.test(mimeHint)) return true;
    return preferDirect;
  } catch {
    return false;
  }
}

/** Only our own media routes carry a wrapped upstream URL. An upstream ?u= is opaque. */
export function playbackSource(src: string, hlsSupported: boolean, preferDirect = false): PlaybackSource {
  let route = "";
  let direct = false;
  try {
    const source = new URL(src);
    if (source.href.startsWith(`${LOCAL}/`) && (source.pathname === "/hls" || source.pathname === "/seg")) {
      route = `${source.pathname}${source.search}${source.hash}`;
      direct = source.pathname === "/seg";
    }
  } catch { /* An unwrapped source is passed intact to the local media route. */ }
  if (!route) {
    direct = isDirectMediaUrl(src, preferDirect);
    const url = direct ? `${LOCAL}/seg?u=${encodeURIComponent(src)}` : playlist(src);
    route = url.slice(LOCAL.length);
    return { engine: hlsSupported && !direct ? "hls.js" : "native", url, route };
  }
  const url = `${LOCAL}${route}`;
  return { engine: hlsSupported && !direct ? "hls.js" : "native", url, route };
}

/** Detach media source and reset the element so hardware decoders and MSE buffers release. */
export function releaseMediaElement(video: HTMLVideoElement): void {
  video.pause();
  if ("srcObject" in video && video.srcObject !== null) {
    try { video.srcObject = null; } catch { /* ignore */ }
  }
  video.removeAttribute("src");
  video.load();
}

let verifiedIosOrigin: string | null = null;
let iosOriginListenersBound = false;

function invalidateIosMediaOrigin(): void {
  verifiedIosOrigin = null;
}

function ensureIosOriginInvalidation(): void {
  if (iosOriginListenersBound || typeof window === "undefined") return;
  iosOriginListenersBound = true;
  window.addEventListener("hg:proxy-changed", invalidateIosMediaOrigin);
  window.addEventListener("hg:line-changed", invalidateIosMediaOrigin);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) invalidateIosMediaOrigin();
    });
  }
}

/** Native AVFoundation cannot fetch WKURLSchemeHandler's hg:// resources. */
export function connectNativeMedia(video: HTMLVideoElement, source: PlaybackSource, callbacks: {
  isCurrent: () => boolean;
  onReady: () => void;
  onError: (message: string) => void;
}) {
  let disposed = false;
  let attachedOrigin: string | null = null;
  let detachOriginProbes: (() => void) | null = null;
  const current = () => !disposed && callbacks.isCurrent();
  const clear = () => {
    detachOriginProbes?.();
    detachOriginProbes = null;
    releaseMediaElement(video);
  };
  clear();
  const attach = (url: string) => {
    if (!current()) return;
    if (isLinuxWebKit) video.removeAttribute("crossorigin");
    else video.crossOrigin = "anonymous";
    video.src = url;
    callbacks.onReady();
  };
  const attachIosOrigin = (origin: string) => {
    attachedOrigin = origin;
    const onLive = () => {
      if (!current() || !attachedOrigin) return;
      verifiedIosOrigin = attachedOrigin;
      video.removeEventListener("loadedmetadata", onLive);
      video.removeEventListener("loadeddata", onLive);
      video.removeEventListener("canplay", onLive);
      video.removeEventListener("playing", onLive);
    };
    const onErr = () => {
      if (attachedOrigin && verifiedIosOrigin === attachedOrigin) {
        invalidateIosMediaOrigin();
      }
    };
    video.addEventListener("loadedmetadata", onLive);
    video.addEventListener("loadeddata", onLive);
    video.addEventListener("canplay", onLive);
    video.addEventListener("playing", onLive);
    video.addEventListener("error", onErr);
    detachOriginProbes = () => {
      video.removeEventListener("loadedmetadata", onLive);
      video.removeEventListener("loadeddata", onLive);
      video.removeEventListener("canplay", onLive);
      video.removeEventListener("playing", onLive);
      video.removeEventListener("error", onErr);
    };
    attach(`${origin}${source.route}`);
  };
  if (platform === "ios") {
    ensureIosOriginInvalidation();
    if (verifiedIosOrigin) {
      attachIosOrigin(verifiedIosOrigin);
    } else {
      // Ask only when native playback needs it. Each attempt can retry a failed server start.
      void invoke<string>("media_http_origin").then(origin => {
        if (!current()) return;
        const parsed = new URL(origin);
        if (!parsed.port || !parsed.href.startsWith(`http://127.0.0.1:${parsed.port}/`)
          || parsed.pathname === "/" || parsed.search || parsed.hash) {
          throw new Error("Invalid local media origin");
        }
        attachIosOrigin(origin.replace(/\/$/, ""));
      }).catch(() => {
        invalidateIosMediaOrigin();
        if (current()) callbacks.onError(tr("player.localMediaServiceFailedToStart"));
      });
    }
  } else attach(source.url);
  return () => {
    disposed = true;
    clear();
  };
}
