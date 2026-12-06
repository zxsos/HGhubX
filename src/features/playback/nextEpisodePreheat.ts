import { useEffect, useRef } from "react";
import { LOCAL, platform } from "../../shared/api/api";
import { playbackSource } from "./mediaTransport";
import type { PlaybackClock } from "./playbackClock";

/** Lead window before episode end to warm the next episode's HLS playlist, key, init map, and first segment. */
export const PREHEAT_LEAD_SECONDS = 18;
const MAX_ATTEMPTED_KEYS = 24;

export function shouldPreheatNext(time: number, duration: number): boolean {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0 || time <= 0) return false;
  const remaining = duration - time;
  if (remaining <= 0) return false;
  return remaining <= Math.min(PREHEAT_LEAD_SECONDS, duration * 0.5);
}

function isAllowedLocalMediaUrl(candidate: string, localOrigin: string): boolean {
  return candidate.startsWith(`${localOrigin}/seg?`) || candidate.startsWith(`${localOrigin}/hls?`);
}

function withPreheatQuery(url: string): string {
  if (/[?&]preheat=1(?:&|$)/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}preheat=1`;
}

function extractQuotedUri(line: string): string | null {
  const match = /\bURI="([^"]+)"/i.exec(line);
  return match?.[1]?.trim() || null;
}

type StreamVariant = { url: string; width: number; height: number; bandwidth: number };

function pickViewportVariant(variants: StreamVariant[], viewport?: { width: number; height: number }): string | undefined {
  if (!variants.length) return undefined;
  if (variants.length === 1) return variants[0].url;
  const withRes = variants.filter((v) => v.width > 0 && v.height > 0);
  if (withRes.length > 0) {
    const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
    const vw = viewport?.width ?? (typeof window !== "undefined" ? window.innerWidth : 1280);
    const vh = viewport?.height ?? (typeof window !== "undefined" ? window.innerHeight : 720);
    const maxW = vw * dpr * 1.05;
    const maxH = vh * dpr * 1.05;
    const fitting = withRes.filter((v) => v.width <= maxW && v.height <= maxH);
    const pool = fitting.length > 0 ? fitting : withRes;
    pool.sort((a, b) => {
      const areaDiff = a.width * a.height - b.width * b.height;
      if (areaDiff !== 0) return fitting.length > 0 ? -areaDiff : areaDiff;
      return fitting.length > 0 ? b.bandwidth - a.bandwidth : a.bandwidth - b.bandwidth;
    });
    return pool[0].url;
  }
  const withBw = variants.filter((v) => v.bandwidth > 0);
  if (withBw.length > 0) {
    withBw.sort((a, b) => a.bandwidth - b.bandwidth);
    return withBw[0].url;
  }
  return variants[0].url;
}

export function extractHlsPreheatTargets(
  playlistText: string,
  localOrigin: string = LOCAL,
  viewport?: { width: number; height: number },
): { variantUrl?: string; assetUrls: string[] } {
  const lines = playlistText.replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || !lines[0].startsWith("#EXTM3U")) return { assetUrls: [] };

  let pendingInf: { width: number; height: number; bandwidth: number } | null = null;
  let sawAnyStreamInf = false;
  const variants: StreamVariant[] = [];
  for (const line of lines) {
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      sawAnyStreamInf = true;
      const res = /\bRESOLUTION=(\d+)x(\d+)/i.exec(line);
      const bw = /\bBANDWIDTH=(\d+)/i.exec(line);
      pendingInf = {
        width: res ? Number(res[1]) : 0,
        height: res ? Number(res[2]) : 0,
        bandwidth: bw ? Number(bw[1]) : 0,
      };
      continue;
    }
    if (pendingInf && !line.startsWith("#")) {
      if (isAllowedLocalMediaUrl(line, localOrigin)) {
        variants.push({ url: line, ...pendingInf });
      }
      pendingInf = null;
    }
  }
  if (sawAnyStreamInf) {
    const picked = pickViewportVariant(variants, viewport);
    return picked ? { variantUrl: picked, assetUrls: [] } : { assetUrls: [] };
  }

  const assets: string[] = [];
  const pushUnique = (candidate: string | null) => {
    if (candidate && isAllowedLocalMediaUrl(candidate, localOrigin) && !assets.includes(candidate)) {
      assets.push(candidate);
    }
  };

  let gotKey = false;
  let gotMap = false;
  let gotSeg = false;
  for (const line of lines) {
    if (line.startsWith("#EXT-X-KEY:")) {
      if (!gotKey && !/\bMETHOD=NONE\b/i.test(line)) {
        pushUnique(extractQuotedUri(line));
        gotKey = true;
      }
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      if (!gotMap) {
        pushUnique(extractQuotedUri(line));
        gotMap = true;
      }
      continue;
    }
    if (!line.startsWith("#") && !gotSeg) {
      pushUnique(line);
      gotSeg = true;
      break;
    }
  }
  return { assetUrls: assets };
}

/**
 * Best-effort warm-up of the next episode's HLS playlist, AES key, init map, and first segment
 * through the local Rust media proxy cache (`PL_CACHE` / `KEY_CACHE` / `SEG_CACHE`).
 * Never fetches non-local URLs and skips direct `/seg` MP4 pass-through sources.
 */
export async function preheatHlsStart(rawUrl: string, signal: AbortSignal, preferDirect = false): Promise<boolean> {
  if (!rawUrl || signal.aborted) return false;
  const source = playbackSource(rawUrl, true, preferDirect);
  if (!source.route.startsWith("/hls") || !source.url.startsWith(`${LOCAL}/`)) return false;

  try {
    const playlistResp = await fetch(withPreheatQuery(source.url), { signal });
    if (!playlistResp.ok || signal.aborted) return false;
    const text = await playlistResp.text();
    if (signal.aborted) return false;

    let { variantUrl, assetUrls } = extractHlsPreheatTargets(text, LOCAL);
    if (variantUrl) {
      const variantResp = await fetch(withPreheatQuery(variantUrl), { signal });
      if (!variantResp.ok || signal.aborted) return false;
      const variantText = await variantResp.text();
      if (signal.aborted) return false;
      assetUrls = extractHlsPreheatTargets(variantText, LOCAL).assetUrls;
    }

    if (assetUrls.length === 0) return false;
    const settled = await Promise.all(
      assetUrls.map(async (assetUrl) => {
        if (signal.aborted) return false;
        const resp = await fetch(withPreheatQuery(assetUrl), { signal });
        if (!resp.ok || signal.aborted) return false;
        if (resp.status !== 204) {
          await resp.arrayBuffer();
        }
        return !signal.aborted;
      }),
    );
    return settled.every(Boolean);
  } catch {
    return false;
  }
}

export function rememberAttemptedKey(set: Set<string>, key: string): boolean {
  if (set.has(key)) return false;
  if (set.size >= MAX_ATTEMPTED_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
  return true;
}

/* iOS WKWebView 的 hls.js 在主线程解封装且走 hg:// scheme handler；延后下一部视频预热，
   避免用户刚起播就连续切滑时在首帧窗口叠加并发 hg:// 预热与取消风暴。 */
const NEXT_FEED_PREHEAT_AFTER_SECONDS = platform === "ios" ? 4 : 1;

export function useNextEpisodePreheat(opts: {
  enabled: boolean;
  clock: PlaybackClock;
  duration: number;
  nextUrl: string;
  scopeKey: string;
  preferDirect?: boolean;
  nextFeedEnabled?: boolean;
  nextFeedUrl?: string;
  nextFeedScopeKey?: string;
}) {
  const {
    enabled, clock, duration, nextUrl, scopeKey, preferDirect = false,
    nextFeedEnabled = false, nextFeedUrl = "", nextFeedScopeKey = "",
  } = opts;
  const attemptedRef = useRef(new Set<string>());
  const flightRef = useRef<{ key: string; controller: AbortController } | null>(null);

  useEffect(() => {
    const cancelFlight = () => {
      if (flightRef.current) {
        flightRef.current.controller.abort();
        flightRef.current = null;
      }
    };
    const hasEpTarget = enabled && Boolean(nextUrl) && duration > 0;
    const hasFeedTarget = nextFeedEnabled && Boolean(nextFeedUrl);
    if (!hasEpTarget && !hasFeedTarget) {
      cancelFlight();
      return;
    }

    const epKey = hasEpTarget ? `${scopeKey}|${nextUrl}` : "";
    const feedKey = hasFeedTarget ? `${nextFeedScopeKey}|${nextFeedUrl}` : "";
    const trigger = (key: string, url: string) => {
      if (flightRef.current?.key === key || attemptedRef.current.has(key)) return;
      cancelFlight();
      const controller = new AbortController();
      flightRef.current = { key, controller };
      void preheatHlsStart(url, controller.signal, preferDirect).finally(() => {
        if (flightRef.current?.controller === controller) flightRef.current = null;
        if (!controller.signal.aborted) rememberAttemptedKey(attemptedRef.current, key);
      });
    };
    const check = () => {
      if (document.hidden) return;
      const t = clock.getSnapshot();
      if (hasEpTarget && shouldPreheatNext(t, duration)) {
        trigger(epKey, nextUrl);
        return;
      }
      if (hasFeedTarget && t >= NEXT_FEED_PREHEAT_AFTER_SECONDS && !flightRef.current) {
        trigger(feedKey, nextFeedUrl);
      }
    };

    check();
    const unsub = clock.subscribe(check);
    return () => {
      unsub();
      if (flightRef.current && (flightRef.current.key === epKey || flightRef.current.key === feedKey)) cancelFlight();
    };
  }, [enabled, clock, duration, nextUrl, scopeKey, nextFeedEnabled, nextFeedUrl, nextFeedScopeKey, preferDirect]);
}
