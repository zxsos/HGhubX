import { invoke } from "@tauri-apps/api/core";
import { isLinuxWebKit, LOCAL, platform, playlist } from "../../shared/api/api";
import { tr } from "../../shared/i18n";

type PlaybackSource = { engine: "hls.js" | "native"; url: string; route: string };

const DIRECT_MEDIA_EXT_RE = /\.(?:mp4|m4v|webm|mov|ogv)$/i;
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

/** Native AVFoundation cannot fetch WKURLSchemeHandler's hg:// resources. */
export function connectNativeMedia(video: HTMLVideoElement, source: PlaybackSource, callbacks: {
  isCurrent: () => boolean;
  onReady: () => void;
  onError: (message: string) => void;
}) {
  let disposed = false;
  const current = () => !disposed && callbacks.isCurrent();
  const clear = () => releaseMediaElement(video);
  clear();
  const attach = (url: string) => {
    if (!current()) return;
    if (isLinuxWebKit) video.removeAttribute("crossorigin");
    else video.crossOrigin = "anonymous";
    video.src = url;
    callbacks.onReady();
  };
  if (platform === "ios") {
    // Ask only when native playback needs it. Each attempt can retry a failed server start.
    void invoke<string>("media_http_origin").then(origin => {
      if (!current()) return;
      const parsed = new URL(origin);
      if (!parsed.port || !parsed.href.startsWith(`http://127.0.0.1:${parsed.port}/`)
        || parsed.pathname === "/" || parsed.search || parsed.hash) {
        throw new Error("Invalid local media origin");
      }
      attach(`${origin.replace(/\/$/, "")}${source.route}`);
    }).catch(() => {
      if (current()) callbacks.onError(tr("player.localMediaServiceFailedToStart"));
    });
  } else attach(source.url);
  return () => {
    disposed = true;
    clear();
  };
}
