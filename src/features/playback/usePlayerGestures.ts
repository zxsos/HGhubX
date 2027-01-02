import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import type { PlaybackClock } from "./playbackClock";
import type { VideoHandle } from "./VideoSurface";
import {
  clampGestureSeek, getHoldPoint, initialHoldSpeedStep, moveSpeedHold, startSpeedHold,
  DOUBLE_TAP_MS, HOLD_DELAY_MS, HOLD_SPEED_STEPS, TAP_JUMP_SECS,
  type MobileGestureCue, type SpeedHold,
} from "./mobileHold";
import { createScrubPreviewStore } from "./scrubPreviewStore";
import { triggerHaptic } from "../../shared/lib/haptics";

type Args = {
  videoRef: RefObject<VideoHandle | null>;
  playbackClock: PlaybackClock;
  active: boolean;
  /** Gesture layer is usable: mobile, controls shown, player not locked. */
  enabled: boolean;
  /** Base playback rate; temporary hold and locked speed sit above it. */
  rate: number;
  /** Source key: a new video part drops the locked speed. */
  src: string;
  duration: number;
  onSingleTap: () => void;
  /** Reveal the inline controls when a scrub or hold starts (like Feed's wake). */
  onReveal?: () => void;
};

type Gesture = {
  pointerId: number;
  x: number;
  y: number;
  clientX: number;
  clientY: number;
  t: number;
  left: number;
  top: number;
  width: number;
  height: number;
  base: number;
  playing: boolean;
  mode: "idle" | "hold" | "scrub";
  hold: SpeedHold | null;
  timer: number | null;
};

/**
 * The Feed player's touch gestures for the standalone post-detail `Player`:
 * horizontal drag scrubs with a preview pill, long press (280 ms) speeds up and tunes by
 * sliding sideways, sliding up locks the speed, double tap seeks ±10 s or toggles playback,
 * single tap toggles the inline controls. Only horizontal / hold / taps are consumed, so the
 * page keeps scrolling vertically while a finger starts over the video.
 */
export function usePlayerGestures({ videoRef, playbackClock, active, enabled, rate, src, duration, onSingleTap, onReveal }: Args) {
  const [holdSpeed, setHoldSpeed] = useState(0);
  const [locked, setLocked] = useState<{ src: string; rate: number } | null>(null);
  const lockedRate = active && locked?.src === src ? locked.rate : 0;
  const [cue, setCue] = useState<MobileGestureCue | null>(null);
  const cueTimer = useRef<number | undefined>(undefined);
  const scrubPreview = useMemo(() => createScrubPreviewStore(), []);
  const [gestureScrubbing, setGestureScrubbing] = useState(false);
  const scrubTarget = useRef<number | null>(null);

  const latest = useRef({ active, enabled, rate, src, duration, onSingleTap, onReveal, lockedRate, videoRef, playbackClock });
  latest.current = { active, enabled, rate, src, duration, onSingleTap, onReveal, lockedRate, videoRef, playbackClock };

  const gesture = useRef<Gesture | null>(null);
  const pointers = useRef<Set<number>>(new Set());
  const lastTap = useRef<{ timer: number; x: number; y: number } | null>(null);
  const layerEl = useRef<HTMLDivElement | null>(null);
  const touchGuard = useRef<((event: TouchEvent) => void) | null>(null);
  if (!touchGuard.current) {
    touchGuard.current = (event: TouchEvent) => {
      const g = gesture.current;
      if (!g || !event.cancelable) return;
      // Once a scrub or hold is recognized, stop the page from scrolling under the finger.
      // Before that (idle), only a horizontal-dominant drag is claimed; vertical movement is left
      // to the page so the article still scrolls naturally.
      if (g.mode === "scrub" || g.mode === "hold") {
        event.preventDefault();
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      const dx = Math.abs(touch.clientX - g.clientX);
      const dy = Math.abs(touch.clientY - g.clientY);
      if (dx > 14 && dx > dy) event.preventDefault();
    };
  }
  const layerRef = useCallback((el: HTMLDivElement | null) => {
    const guard = touchGuard.current;
    if (!guard || layerEl.current === el) return;
    layerEl.current?.removeEventListener("touchmove", guard);
    layerEl.current = el;
    el?.addEventListener("touchmove", guard, { passive: false });
  }, []);

  const clearTap = useCallback(() => {
    window.clearTimeout(lastTap.current?.timer);
    lastTap.current = null;
  }, []);

  const updateHold = useCallback((hold: SpeedHold) => {
    const temporary = HOLD_SPEED_STEPS[hold.step];
    setHoldSpeed(temporary);
    setCue({
      kind: "fast",
      rate: temporary,
      armed: hold.armed,
      canDecrease: hold.step > 0,
      canIncrease: hold.step < HOLD_SPEED_STEPS.length - 1,
    });
  }, []);

  const stopHold = useCallback(() => {
    setHoldSpeed(0);
    setCue((previous) => (previous?.kind === "fast" ? null : previous));
  }, []);

  const unlockSpeed = useCallback(() => setLocked(null), []);

  const jump = useCallback((direction: -1 | 1) => {
    const st = latest.current;
    const handle = st.videoRef.current;
    const video = handle?.el();
    if (!handle || !video || !handle.isActive() || document.hidden || !Number.isFinite(video.duration) || video.duration <= 0) return;
    const time = video.currentTime;
    const target = clampGestureSeek(time + direction * TAP_JUMP_SECS, video.duration);
    const delta = direction < 0 ? time - target : target - time;
    if (delta > 0.05) {
      try { handle.seek(target, "mobile_double_tap"); }
      catch { return; }
      st.playbackClock.publish(target);
      triggerHaptic("tick");
    }
    const seconds = delta > 0.05 ? Math.max(1, Math.round(delta)) : 0;
    const zone = direction < 0 ? "left" as const : "right" as const;
    setCue((previous) => ({
      kind: "jump",
      zone,
      seconds: previous?.kind === "jump" && previous.zone === zone ? previous.seconds + seconds : seconds,
    }));
    window.clearTimeout(cueTimer.current);
    cueTimer.current = window.setTimeout(() => setCue(null), 760);
  }, []);

  const finish = (cancelled: boolean, e?: ReactPointerEvent<HTMLDivElement>) => {
    if (e) {
      // A normal pointerup is followed by lostpointercapture; do not cancel its pending double tap.
      if (!pointers.current.delete(e.pointerId)) return;
    } else {
      pointers.current.clear();
    }
    const g = gesture.current;
    if (!g) {
      if (cancelled) clearTap();
      return;
    }
    if (e && g.pointerId !== e.pointerId) return;
    gesture.current = null;
    if (g.timer) window.clearTimeout(g.timer);
    if (cancelled) clearTap();
    const st = latest.current;
    if (g.mode === "hold") {
      if (!cancelled && e && g.hold && st.active && !document.hidden) {
        const point = getHoldPoint(e.clientX, e.clientY, { left: g.left, top: g.top, width: g.width, height: g.height }, 0);
        const hold = moveSpeedHold(g.hold, point, HOLD_SPEED_STEPS.length - 1, true);
        if (hold.armed) {
          setLocked({ src: st.src, rate: HOLD_SPEED_STEPS[hold.step] });
          triggerHaptic("medium");
        }
      }
      if (g.hold) stopHold();
      return;
    }
    if (g.mode === "scrub") {
      const target = scrubTarget.current;
      if (!cancelled && target != null && st.active) {
        st.videoRef.current?.seek(target, "mobile_gesture");
        st.playbackClock.publish(target);
      }
      setGestureScrubbing(false);
      scrubPreview.set(null);
      scrubTarget.current = null;
      if (g.playing && st.active) st.videoRef.current?.play("mobile_gesture_resume");
      return;
    }
    if (!cancelled && g.mode === "idle" && Date.now() - g.t < HOLD_DELAY_MS) {
      const first = lastTap.current;
      clearTap();
      if (first && Math.hypot(first.x - g.clientX, first.y - g.clientY) <= 48) {
        const rect = { left: g.left, top: g.top, width: g.width, height: g.height };
        const point = getHoldPoint(g.clientX, g.clientY, rect, 0);
        const position = point.width > 0 ? point.x / point.width : 0.5;
        if (position < 0.30) jump(-1);
        else if (position > 0.70) jump(1);
        else st.videoRef.current?.toggle();
        return;
      }
      lastTap.current = {
        x: g.clientX, y: g.clientY,
        timer: window.setTimeout(() => {
          lastTap.current = null;
          if (latest.current.active && latest.current.enabled) latest.current.onSingleTap();
        }, DOUBLE_TAP_MS),
      };
    }
  };

  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const st = latest.current;
    if (!st.enabled || !st.active || document.hidden || e.button !== 0) return;
    if (pointers.current.size > 0) {
      // A second finger aborts the in-flight gesture instead of tuning or scrubbing.
      finish(true);
      return;
    }
    pointers.current.add(e.pointerId);
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const point = getHoldPoint(e.clientX, e.clientY, rect, 0);
    const pointerId = e.pointerId;
    try { el.setPointerCapture(pointerId); } catch { /* ignore */ }
    const video = st.videoRef.current?.el();
    const g: Gesture = {
      pointerId, x: point.x, y: point.y, clientX: e.clientX, clientY: e.clientY, t: Date.now(),
      left: rect.left, top: rect.top, width: point.width || 1, height: point.height,
      base: video?.currentTime ?? st.playbackClock.getSnapshot(),
      playing: video?.paused === false,
      mode: "idle", hold: null, timer: null,
    };
    if (!st.lockedRate) {
      g.timer = window.setTimeout(() => {
        const cur = gesture.current;
        if (!cur || cur.pointerId !== pointerId || cur.mode !== "idle" || document.hidden) return;
        const handle = latest.current.videoRef.current;
        const media = handle?.el();
        if (!handle || !media || !handle.isActive() || media.paused || !latest.current.enabled) return;
        cur.mode = "hold";
        clearTap();
        latest.current.onReveal?.();
        cur.hold = startSpeedHold({ x: cur.x, y: cur.y, width: cur.width, height: cur.height }, initialHoldSpeedStep(latest.current.rate));
        updateHold(cur.hold);
        triggerHaptic("medium");
      }, HOLD_DELAY_MS);
    }
    gesture.current = g;
  };

  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.pointerId !== e.pointerId || !latest.current.enabled) return;
    const point = getHoldPoint(e.clientX, e.clientY, { left: g.left, top: g.top, width: g.width, height: g.height }, 0);
    if (g.mode === "hold") {
      if (!g.hold) return;
      const before = g.hold;
      const hold = moveSpeedHold(before, point, HOLD_SPEED_STEPS.length - 1, true);
      g.hold = hold;
      if ((hold.armed && !before.armed) || hold.step !== before.step) triggerHaptic("tick");
      if (hold.step !== before.step || hold.armed !== before.armed) updateHold(hold);
      return;
    }
    const dx = point.x - g.x;
    const dy = point.y - g.y;
    if (g.mode === "idle") {
      if (!(Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy))) return;
      if (g.timer) { window.clearTimeout(g.timer); g.timer = null; }
      g.mode = "scrub";
      clearTap();
      latest.current.onReveal?.();
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      latest.current.videoRef.current?.pause("mobile_gesture_scrub");
    }
    if (g.mode === "scrub") {
      const rawTotal = latest.current.videoRef.current?.el()?.duration ?? 0;
      const total = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : latest.current.duration;
      if (!Number.isFinite(total) || total <= 0) return;
      const target = Math.max(0, Math.min(total, g.base + (dx / g.width) * total));
      scrubTarget.current = target;
      scrubPreview.set(target / total);
      setGestureScrubbing(true);
    }
  };

  useEffect(() => {
    finish(true);
    setGestureScrubbing(false);
    scrubPreview.set(null);
    scrubTarget.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, enabled, src]);

  useEffect(() => {
    setLocked(null);
  }, [src, active]);

  useEffect(() => {
    const cancel = () => finish(true);
    const onVisibility = () => { if (document.hidden) cancel(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("orientationchange", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("orientationchange", cancel);
      window.removeEventListener("blur", cancel);
      window.clearTimeout(cueTimer.current);
      const guard = touchGuard.current;
      if (guard) layerEl.current?.removeEventListener("touchmove", guard);
      layerEl.current = null;
      clearTap();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    effRate: holdSpeed || lockedRate || rate,
    lockedRate,
    cue,
    unlockSpeed,
    scrubbing: gestureScrubbing,
    scrubPreview,
    layerRef,
    gestureProps: {
      onPointerDown: onDown,
      onPointerMove: onMove,
      onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => finish(false, e),
      onPointerCancel: (e: ReactPointerEvent<HTMLDivElement>) => finish(true, e),
      onLostPointerCapture: (e: ReactPointerEvent<HTMLDivElement>) => finish(true, e),
      onContextMenu: (e: ReactMouseEvent<HTMLDivElement>) => e.preventDefault(),
    },
  };
}
