import { windowsHevc } from "../../shared/api/api";

const MIME = 'video/mp4; codecs="avc1.640029, mp4a.40.2"';
type Hooks = {
  force: boolean;
  current(): boolean;
  active(): boolean;
  wantsPlay(): boolean;
  resume(): void;
  preparing(): void;
  failed(): void;
  trace(event: string, data?: Record<string, unknown>): void;
};

function hasVideo(v: HTMLVideoElement) {
  const frames = v.getVideoPlaybackQuality?.().totalVideoFrames
    ?? (v as HTMLVideoElement & { webkitDecodedFrameCount?: number }).webkitDecodedFrameCount;
  return v.videoWidth > 0 || v.videoHeight > 0 || frames !== 0;
}

function bufferedAhead(v: HTMLVideoElement, t: number) {
  const ranges = v.buffered;
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= t + 0.04 && t < ranges.end(i)) return ranges.end(i) - t;
  }
  return 0;
}

// Register first, then mutate MSE. Every exit (including a synchronous throw or
// a superseded source) releases both the event listeners and the timeout.
function change(target: EventTarget, event: string, signal: AbortSignal, apply: () => void) {
  return new Promise<void>((resolve, reject) => {
    const finish = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(); };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      target.removeEventListener(event, finish);
      target.removeEventListener("error", fail);
    };
    const timer = window.setTimeout(fail, 6000);
    signal.addEventListener("abort", fail);
    target.addEventListener(event, finish);
    target.addEventListener("error", fail);
    try { apply(); } catch { fail(); }
  });
}

/** One detector and one serialized MSE writer per attached native /seg source. */
export function watchWindowsHevc(v: HTMLVideoElement, route: string, hooks: Hooks) {
  if (typeof MediaSource === "undefined" || !MediaSource.isTypeSupported(MIME)) return () => {};
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const current = () => !signal.aborted && hooks.current();
  let id = "";
  let blob = "";
  let checked = false;
  let first: { at: number; time: number } | undefined;
  let idle: number | undefined;
  const release = () => {
    clearTimeout(idle);
    if (id) void windowsHevc.close(id).catch(() => {});
    id = "";
  };
  const dispose = () => {
    lifetime.abort();
    release();
    if (blob) URL.revokeObjectURL(blob);
    blob = "";
  };
  async function open() {
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, "0")).join("");
    id = key;
    const ok = await windowsHevc.open(key, route);
    if (!current() || key !== id) {
      if (ok) void windowsHevc.close(key).catch(() => {});
      return false;
    }
    if (!ok) id = ""; // Rust already released an ineligible probe.
    return ok;
  }

  async function switchPlayer() {
    hooks.trace("hevc.probe", { forced: hooks.force });
    // An audio-only file, unsupported container or working AVC must stay native.
    if (!await open() || !current() || v.ended || (!hooks.force && hasVideo(v))) return dispose();
    if (document.hidden || !hooks.active() || !hooks.wantsPlay() || v.paused || v.seeking) {
      release();
      checked = false;
      first = undefined;
      return;
    }
    const duration = v.duration;
    const ms = new MediaSource();
    v.pause();
    hooks.preparing();
    hooks.trace("hevc.preparing");
    blob = URL.createObjectURL(ms);
    let time = v.currentTime;
    const rate = v.playbackRate;
    await change(ms, "sourceopen", signal, () => {
      v.src = blob;
      v.currentTime = time;
      v.playbackRate = rate;
    });
    if (!current()) return;
    const sb = ms.addSourceBuffer(MIME);
    ms.duration = duration;
    let start: number | null = Math.max(0, Math.floor(time) - 1);
    let seek: number | null = null;
    let initial = true;
    let eof = false;
    let writing = false;
    const onPause = () => {
      clearTimeout(idle);
      idle = window.setTimeout(() => {
        if (!v.paused || !current()) return;
        if (writing) onPause();
        else release();
      }, 30000);
    };
    const pump = async () => {
      if (writing || !current() || !hooks.active()) return;
      writing = true;
      try {
        while (current() && hooks.active()) {
          const position = initial ? time : v.currentTime;
          if (seek !== null) {
            start = Math.max(0, Math.floor(seek) - 1);
            seek = null;
            eof = false;
            if (sb.buffered.length) {
              await change(sb, "updateend", signal, () => sb.remove(0, Infinity));
              if (!current()) return;
            }
            if (seek !== null || !hooks.active()) continue;
            ms.duration = duration;
          }
          if (eof || !hooks.wantsPlay() || (!initial && v.paused)) return;
          if (bufferedAhead(v, position) >= 12) return;
          if (!id) {
            if (!await open()) throw new Error();
            start = Math.max(0, Math.floor(position) - 1);
          }
          if (!current() || !hooks.active() || seek !== null) continue;
          const from = start;
          const key = id;
          const data = await windowsHevc.next(key, from);
          if (!current() || key !== id || seek !== null) continue;
          if (!(data instanceof ArrayBuffer)) throw new Error();
          if (!data.byteLength) {
            if (initial || from !== null) throw new Error();
            ms.endOfStream();
            eof = true;
            release();
            return;
          }
          if (from !== null) {
            sb.timestampOffset = from;
            start = null;
          }
          await change(sb, "updateend", signal, () => sb.appendBuffer(data));
          if (!current() || seek !== null) continue;
          if (initial && bufferedAhead(v, time) > 0) {
            initial = false;
            if (Math.abs(v.currentTime - time) > 0.01) v.currentTime = time;
            hooks.trace("hevc.buffered", { time });
            if (hooks.active() && hooks.wantsPlay()) hooks.resume();
          }
          if (position > 25 && sb.buffered.length && sb.buffered.start(0) < position - 25) {
            await change(sb, "updateend", signal, () => sb.remove(0, position - 18));
          }
        }
      } finally {
        writing = false;
      }
    };
    const wake = () => {
      if (!v.paused) clearTimeout(idle);
      void pump().catch(fail);
    };
    const onSeek = () => {
      const target = v.currentTime;
      // Ignore our own metadata seek only while preparing the first frame.
      // A subsequent user seek replaces any pending request, even during an IPC pull.
      if (initial && Math.abs(target - time) < 0.01) return;
      if (initial) time = target;
      seek = bufferedAhead(v, target) > 0 ? null : target;
      wake();
    };
    for (const event of ["play", "playing", "waiting", "timeupdate"]) v.addEventListener(event, wake, { signal });
    v.addEventListener("seeking", onSeek, { signal });
    v.addEventListener("pause", onPause, { signal });
    document.addEventListener("visibilitychange", wake, { signal });
    await pump();
  }

  function fail() {
    const notify = current() && !v.error && (blob || (!hasVideo(v) && hooks.wantsPlay() && !v.ended));
    dispose();
    if (notify) {
      hooks.trace("hevc.failed");
      v.pause();
      hooks.failed();
    }
  }
  const reset = () => { first = undefined; };
  const observe = () => {
    if (checked || !current()) return;
    if (!hooks.force && hasVideo(v)) return dispose();
    if (document.hidden || !hooks.active() || !hooks.wantsPlay() || v.ended || v.paused || v.seeking
      || v.readyState < 3 || !Number.isFinite(v.duration) || v.duration <= 0) return reset();
    const now = performance.now();
    if (!first || v.currentTime < first.time) first = { time: v.currentTime, at: now };
    if (!hooks.force && (now - first.at < 900 || v.currentTime - first.time < 0.75)) return;
    checked = true;
    void switchPlayer().catch(fail);
  };
  for (const event of ["pause", "seeking", "waiting", "emptied"]) v.addEventListener(event, reset, { signal });
  for (const event of ["playing", "timeupdate"]) v.addEventListener(event, observe, { signal });
  document.addEventListener("visibilitychange", reset, { signal });
  v.addEventListener("error", dispose, { signal });
  return dispose;
}
