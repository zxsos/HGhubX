import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { triggerHaptic } from "../../shared/lib/haptics";
import {
  clampGestureSeek,
  DOUBLE_TAP_MS,
  getGestureZone,
  getHoldPoint,
  HOLD_DELAY_MS,
  HOLD_SPEED_STEPS,
  initialHoldSpeedStep,
  moveSpeedHold,
  startSpeedHold,
  TAP_JUMP_SECS,
  type GestureZone,
  type HoldRect,
  type MobileGestureCue,
  type SpeedHold,
} from "../feed/mobileHold";
import { createScrubPreviewStore, type ScrubPreviewStore } from "../feed/scrubPreviewStore";
import type { PlaybackClock } from "./playbackClock";
import type { VideoHandle } from "./VideoSurface";

const SCRUB_THRESHOLD_PX = 12;
const SCROLL_THRESHOLD_PX = 10;
const DOUBLE_TAP_MAX_DIST_PX = 48;
const CLICK_SUPPRESS_MS = 400;
const JUMP_CUE_MS = 760;

const INTERACTIVE_SELECTOR = [
  "button",
  "input",
  "select",
  "textarea",
  "a",
  "[role='button']",
  "[role='slider']",
  "[role='menu']",
  "[role='menuitem']",
  "[role='menuitemradio']",
  "[role='dialog']",
  ".player-inline-controls",
  "[data-speed-lock-active]",
  "[data-no-gesture]",
].join(", ");

type ActiveGesture = {
  pointerId: number;
  el: HTMLDivElement;
  x: number;
  y: number;
  lastX: number;
  lastY: number;
  clientX: number;
  clientY: number;
  t: number;
  mode: "idle" | "scroll" | "scrub" | "hold";
  base: number;
  width: number;
  playing: boolean;
  zone: GestureZone;
  hold: SpeedHold | null;
  rect: HoldRect;
  timer: number | null;
  touchMoveCleanup: (() => void) | null;
};

export type UsePlayerGesturesOptions = {
  enabled: boolean;
  active: boolean;
  controlsLocked: boolean;
  src: string;
  rate: number;
  duration: number;
  surfaceRef: RefObject<VideoHandle | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  playbackClock: PlaybackClock;
  onSeekCommit: (target: number, input: string) => void;
  onSingleTap: () => void;
  onTogglePlayPause: () => void;
  onRevealControls: () => void;
};

export type UsePlayerGesturesResult = {
  scrubPreview: ScrubPreviewStore;
  gestureScrubbing: boolean;
  holdSpeed: number;
  lockedRate: number;
  cue: MobileGestureCue | null;
  unlockSpeed: () => void;
  consumeSuppressedClick: () => boolean;
  bind: {
    onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onLostPointerCapture: (e: ReactPointerEvent<HTMLDivElement>) => void;
    onContextMenu: (e: ReactMouseEvent<HTMLDivElement>) => void;
  };
};

/**
 * Mobile touch gestures for the embedded PostDetail Player (parity with Feed):
 * - Horizontal drag scrubs live via ScrubPreviewStore and commits on release.
 * - 280ms long-press activates temporary speed, horizontal slide tunes steps,
 *   upward swipe arms lock; top speed pill unlocks back to base rate.
 * - Double-tap left/right seeks ±10s, center double-tap toggles play/pause,
 *   single-tap toggles inline controls visibility.
 * - Vertical drag yields immediately to native article scroll (`touch-action: pan-y`).
 */
export function usePlayerGestures({
  enabled,
  active,
  controlsLocked,
  src,
  rate,
  duration,
  surfaceRef,
  videoRef,
  playbackClock,
  onSeekCommit,
  onSingleTap,
  onTogglePlayPause,
  onRevealControls,
}: UsePlayerGesturesOptions): UsePlayerGesturesResult {
  const scrubPreview = useMemo(() => createScrubPreviewStore(), []);
  const [gestureScrubbing, setGestureScrubbing] = useState(false);
  const [holdSpeed, setHoldSpeed] = useState(0);
  const [locked, setLocked] = useState<{ src: string; rate: number } | null>(null);
  const lockedRate = enabled && active && !controlsLocked && locked?.src === src ? locked.rate : 0;
  const [cue, setCue] = useState<MobileGestureCue | null>(null);

  const gestureRef = useRef<ActiveGesture | null>(null);
  const scrubTargetRef = useRef<number | null>(null);
  const cueTimerRef = useRef<number | undefined>(undefined);
  const lastTapRef = useRef<{ timer: number; clientX: number; clientY: number; zone: GestureZone } | null>(null);
  const suppressClickUntilRef = useRef(0);

  const latestRef = useRef({
    enabled,
    active,
    controlsLocked,
    src,
    rate,
    duration,
    lockedRate,
    onSeekCommit,
    onSingleTap,
    onTogglePlayPause,
    onRevealControls,
  });
  latestRef.current = {
    enabled,
    active,
    controlsLocked,
    src,
    rate,
    duration,
    lockedRate,
    onSeekCommit,
    onSingleTap,
    onTogglePlayPause,
    onRevealControls,
  };

  const clearTap = useCallback(() => {
    if (lastTapRef.current) {
      window.clearTimeout(lastTapRef.current.timer);
      lastTapRef.current = null;
    }
  }, []);

  const updateHold = useCallback(({ step, armed }: SpeedHold) => {
    const temporaryRate = HOLD_SPEED_STEPS[step];
    setHoldSpeed(temporaryRate);
    setCue({
      kind: "fast",
      rate: temporaryRate,
      armed,
      canDecrease: step > 0,
      canIncrease: step < HOLD_SPEED_STEPS.length - 1,
    });
  }, []);

  const stopHold = useCallback(() => {
    setHoldSpeed(0);
    setCue((prev) => (prev?.kind === "fast" ? null : prev));
  }, []);

  const unlockSpeed = useCallback(() => {
    setLocked(null);
    latestRef.current.onRevealControls();
  }, []);

  const jump = useCallback((zone: "left" | "right") => {
    const handle = surfaceRef.current;
    const video = videoRef.current ?? handle?.el() ?? null;
    if (!handle || !video || !handle.isActive() || document.hidden || !Number.isFinite(video.duration) || video.duration <= 0) {
      return;
    }
    const time = video.currentTime;
    const target = clampGestureSeek(time + (zone === "left" ? -TAP_JUMP_SECS : TAP_JUMP_SECS), video.duration);
    const delta = zone === "left" ? time - target : target - time;
    if (delta > 0.05) {
      try {
        handle.seek(target, "mobile_double_tap");
      } catch {
        return;
      }
      playbackClock.publish(target);
      triggerHaptic("tick");
    }
    const seconds = delta > 0.05 ? Math.max(1, Math.round(delta)) : 0;
    setCue((prev) => ({
      kind: "jump",
      zone,
      seconds: prev?.kind === "jump" && prev.zone === zone ? prev.seconds + seconds : seconds,
    }));
    window.clearTimeout(cueTimerRef.current);
    cueTimerRef.current = window.setTimeout(() => {
      cueTimerRef.current = undefined;
      setCue((prev) => (prev?.kind === "jump" ? null : prev));
    }, JUMP_CUE_MS);
  }, [playbackClock, surfaceRef, videoRef]);

  const lockTouchScroll = useCallback((g: ActiveGesture) => {
    if (g.touchMoveCleanup) return;
    const onTouchMove = (ev: TouchEvent) => {
      if (ev.cancelable) ev.preventDefault();
    };
    g.el.addEventListener("touchmove", onTouchMove, { passive: false });
    g.touchMoveCleanup = () => {
      g.el.removeEventListener("touchmove", onTouchMove);
    };
  }, []);

  const finishGesture = useCallback((cancelled: boolean, e?: ReactPointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g) {
      if (cancelled) clearTap();
      return;
    }
    if (e && g.pointerId !== e.pointerId) return;
    gestureRef.current = null;
    if (g.timer !== null) {
      window.clearTimeout(g.timer);
      g.timer = null;
    }
    if (g.touchMoveCleanup) {
      g.touchMoveCleanup();
      g.touchMoveCleanup = null;
    }
    if (cancelled) clearTap();

    if (g.mode === "scroll") return;

    if (g.mode === "hold") {
      suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;
      const cur = latestRef.current;
      if (!cancelled && e && g.hold && cur.enabled && cur.active && !cur.controlsLocked && !document.hidden && surfaceRef.current?.isActive()) {
        const point = getHoldPoint(e.clientX, e.clientY, g.rect, 0);
        const hold = moveSpeedHold(g.hold, point, HOLD_SPEED_STEPS.length - 1, true);
        if (hold.armed) {
          setLocked({ src: cur.src, rate: HOLD_SPEED_STEPS[hold.step] });
          triggerHaptic("medium");
        }
      }
      if (g.hold) stopHold();
      return;
    }

    if (g.mode === "scrub") {
      suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;
      const target = scrubTargetRef.current;
      if (!cancelled && target !== null) {
        latestRef.current.onSeekCommit(target, "mobile_gesture");
      }
      setGestureScrubbing(false);
      scrubPreview.set(null);
      scrubTargetRef.current = null;
      if (g.playing && latestRef.current.active) {
        surfaceRef.current?.play();
      }
      return;
    }

    if (!cancelled && g.mode === "idle" && Date.now() - g.t < HOLD_DELAY_MS) {
      suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;
      const first = lastTapRef.current;
      clearTap();
      if (first && first.zone === g.zone && Math.hypot(first.clientX - g.clientX, first.clientY - g.clientY) <= DOUBLE_TAP_MAX_DIST_PX) {
        if (g.zone === "center") {
          latestRef.current.onTogglePlayPause();
        } else {
          jump(g.zone);
        }
      } else {
        lastTapRef.current = {
          clientX: g.clientX,
          clientY: g.clientY,
          zone: g.zone,
          timer: window.setTimeout(() => {
            lastTapRef.current = null;
            const cur = latestRef.current;
            if (!cur.enabled || !cur.active || cur.controlsLocked) return;
            cur.onSingleTap();
          }, DOUBLE_TAP_MS),
        };
      }
    }
  }, [clearTap, jump, scrubPreview, stopHold, surfaceRef]);

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const cur = latestRef.current;
    if (!cur.enabled || !cur.active || cur.controlsLocked || document.hidden || !e.isPrimary) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest(INTERACTIVE_SELECTOR)) return;
    if (gestureRef.current) return;

    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const point = getHoldPoint(e.clientX, e.clientY, rect, 0);
    const video = videoRef.current ?? surfaceRef.current?.el() ?? null;
    const pointerId = e.pointerId;

    const g: ActiveGesture = {
      pointerId,
      el,
      x: point.x,
      y: point.y,
      lastX: point.x,
      lastY: point.y,
      clientX: e.clientX,
      clientY: e.clientY,
      t: Date.now(),
      mode: "idle",
      base: video?.currentTime ?? playbackClock.getSnapshot(),
      width: point.width || 1,
      playing: video?.paused === false,
      zone: getGestureZone(point.x, point.width),
      hold: null,
      rect,
      touchMoveCleanup: null,
      timer: window.setTimeout(() => {
        const activeGesture = gestureRef.current;
        const latest = latestRef.current;
        if (!activeGesture || activeGesture.pointerId !== pointerId || activeGesture.mode !== "idle" || document.hidden) return;
        const handle = surfaceRef.current;
        const mediaEl = videoRef.current ?? handle?.el() ?? null;
        if (!handle || !mediaEl || !handle.isActive() || !latest.enabled || !latest.active || latest.controlsLocked || latest.lockedRate > 0 || mediaEl.paused) {
          return;
        }
        const startPoint = {
          x: activeGesture.lastX,
          y: activeGesture.lastY,
          width: activeGesture.rect.width,
          height: activeGesture.rect.height,
        };
        activeGesture.x = startPoint.x;
        activeGesture.y = startPoint.y;
        activeGesture.mode = "hold";
        activeGesture.timer = null;
        clearTap();
        lockTouchScroll(activeGesture);
        try {
          activeGesture.el.setPointerCapture(pointerId);
        } catch {
          /* ignore capture failures on synthetic/touch pointers */
        }
        activeGesture.hold = startSpeedHold(startPoint, initialHoldSpeedStep(latest.rate));
        window.clearTimeout(cueTimerRef.current);
        updateHold(activeGesture.hold);
        triggerHaptic("medium");
      }, HOLD_DELAY_MS),
    };
    gestureRef.current = g;
  }, [clearTap, lockTouchScroll, playbackClock, surfaceRef, updateHold, videoRef]);

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    const point = getHoldPoint(e.clientX, e.clientY, g.rect, 0);
    g.lastX = point.x;
    g.lastY = point.y;
    const dx = point.x - g.x;
    const dy = point.y - g.y;

    if (g.mode === "scroll") return;

    if (g.mode === "hold") {
      if (g.hold) {
        const before = g.hold;
        const hold = moveSpeedHold(before, point, HOLD_SPEED_STEPS.length - 1, true);
        g.hold = hold;
        if ((hold.armed && !before.armed) || hold.step !== before.step) triggerHaptic("tick");
        if (hold.step !== before.step || hold.armed !== before.armed) updateHold(hold);
      }
      return;
    }

    if (g.mode === "idle") {
      if (Math.abs(dy) > SCROLL_THRESHOLD_PX && Math.abs(dy) >= Math.abs(dx) * 0.9) {
        if (g.timer !== null) {
          window.clearTimeout(g.timer);
          g.timer = null;
        }
        g.mode = "scroll";
        clearTap();
        return;
      }
      if (Math.abs(dx) > SCRUB_THRESHOLD_PX && Math.abs(dx) > Math.abs(dy) * 1.15) {
        if (g.timer !== null) {
          window.clearTimeout(g.timer);
          g.timer = null;
        }
        g.mode = "scrub";
        clearTap();
        lockTouchScroll(g);
        try {
          g.el.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
        latestRef.current.onRevealControls();
        if (g.playing) surfaceRef.current?.pause();
      } else {
        return;
      }
    }

    if (g.mode === "scrub") {
      const video = videoRef.current ?? surfaceRef.current?.el() ?? null;
      const rawTotal = latestRef.current.duration || video?.duration || 0;
      const total = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 0;
      if (!total) return;
      const target = Math.max(0, Math.min(total, g.base + (dx / g.width) * total));
      scrubTargetRef.current = target;
      scrubPreview.set(target / total);
      setGestureScrubbing(true);
    }
  }, [clearTap, lockTouchScroll, scrubPreview, surfaceRef, updateHold, videoRef]);

  const onPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    finishGesture(false, e);
  }, [finishGesture]);

  const onPointerCancel = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    finishGesture(true, e);
  }, [finishGesture]);

  const onLostPointerCapture = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    /* Touch pointers are implicitly captured by the <video> child; that release bubbles here
       when we take capture for scrub/hold, or after pointerup. Only our own capture loss counts. */
    if (e.target !== e.currentTarget || !gestureRef.current) return;
    finishGesture(true, e);
  }, [finishGesture]);

  const onContextMenu = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    const mode = gestureRef.current?.mode;
    if (mode === "hold" || mode === "scrub") {
      e.preventDefault();
    }
  }, []);

  const consumeSuppressedClick = useCallback(() => {
    if (Date.now() <= suppressClickUntilRef.current) {
      suppressClickUntilRef.current = 0;
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    const cancel = () => {
      finishGesture(true);
      clearTap();
      window.clearTimeout(cueTimerRef.current);
      cueTimerRef.current = undefined;
      setCue(null);
    };
    const onVisibility = () => {
      if (!document.hidden) return;
      cancel();
      setLocked(null);
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("orientationchange", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("orientationchange", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, [enabled, active, controlsLocked, src, clearTap, finishGesture]);

  const bind = useMemo(() => ({
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onLostPointerCapture,
    onContextMenu,
  }), [onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onLostPointerCapture, onContextMenu]);

  return {
    scrubPreview,
    gestureScrubbing,
    holdSpeed,
    lockedRate,
    cue,
    unlockSpeed,
    consumeSuppressedClick,
    bind,
  };
}
