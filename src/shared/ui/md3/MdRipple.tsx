import React, { useEffect, useRef } from "react";
import { isAndroidMd3Enabled } from "../../lib/dynamicColor";

const TOUCH_DELAY_MS = 110;
const TOUCH_MOVE_SLOP_SQ = 10 * 10;
const MIN_PRESS_MS = 120;
const FADE_OUT_MS = 225;

function matchesMedia(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

function isParentDisabled(el: HTMLElement): boolean {
  return (
    el.hasAttribute("disabled")
    || el.getAttribute("aria-disabled") === "true"
  );
}

/**
 * Native Material Design 3 pointer-origin touch ripple.
 * Renders nothing on non-Android platforms and Android TV so there is zero DOM or listener overhead.
 */
export function MdRipple({
  className,
  disabled,
}: {
  className?: string;
  disabled?: boolean;
}): React.ReactElement | null {
  const enabled = isAndroidMd3Enabled();
  const hostRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!enabled || disabled) return;
    const host = hostRef.current;
    const parent = host?.parentElement;
    if (!host || !parent) return;

    let activeWave: HTMLSpanElement | null = null;
    let pressStartedAt = 0;
    let touchTimer: number | null = null;
    let pendingPointer: {
      id: number;
      startX: number;
      startY: number;
      clientX: number;
      clientY: number;
    } | null = null;

    const trackedTimers = new Set<number>();
    const trackedWaves = new Set<HTMLSpanElement>();

    const scheduleTimer = (fn: () => void, ms: number): number => {
      const id = window.setTimeout(() => {
        trackedTimers.delete(id);
        fn();
      }, ms);
      trackedTimers.add(id);
      return id;
    };

    const clearTouchTimer = () => {
      if (touchTimer !== null) {
        window.clearTimeout(touchTimer);
        trackedTimers.delete(touchTimer);
        touchTimer = null;
      }
    };

    const removeWave = (wave: HTMLSpanElement) => {
      trackedWaves.delete(wave);
      if (wave.parentNode === host) {
        host.removeChild(wave);
      }
    };

    const fadeWave = (wave: HTMLSpanElement, delayMs: number) => {
      const startFade = () => {
        wave.classList.add("is-fading");
        scheduleTimer(() => removeWave(wave), FADE_OUT_MS + 35);
      };
      if (delayMs > 0) {
        scheduleTimer(startFade, delayMs);
      } else {
        startFade();
      }
    };

    const releaseActiveWave = () => {
      if (!activeWave) return;
      const wave = activeWave;
      activeWave = null;
      const elapsed = Date.now() - pressStartedAt;
      fadeWave(wave, Math.max(0, MIN_PRESS_MS - elapsed));
    };

    const launchWave = (clientX: number, clientY: number) => {
      if (matchesMedia("(forced-colors: active)")) return;
      if (activeWave) {
        releaseActiveWave();
      }
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const reducedMotion = matchesMedia("(prefers-reduced-motion: reduce)");
      const wave = document.createElement("span");
      wave.className = reducedMotion ? "md3-ripple-wave is-reduced" : "md3-ripple-wave";

      if (!reducedMotion) {
        const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
        const y = Math.max(0, Math.min(rect.height, clientY - rect.top));
        const maxDist = Math.max(
          Math.hypot(x, y),
          Math.hypot(rect.width - x, y),
          Math.hypot(x, rect.height - y),
          Math.hypot(rect.width - x, rect.height - y),
        );
        const diameter = Math.min(Math.max(Math.ceil(maxDist * 2) + 8, 24), 1200);
        wave.style.width = `${diameter}px`;
        wave.style.height = `${diameter}px`;
        wave.style.left = `${x - diameter / 2}px`;
        wave.style.top = `${y - diameter / 2}px`;
      }

      host.appendChild(wave);
      trackedWaves.add(wave);
      // Force style flush so transition from scale(0.18)/opacity:0 triggers reliably on Chrome 66+.
      void wave.offsetWidth;
      wave.classList.add("is-pressed");
      activeWave = wave;
      pressStartedAt = Date.now();
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      if (isParentDisabled(parent)) return;
      if (matchesMedia("(forced-colors: active)")) return;

      clearTouchTimer();

      if (event.pointerType === "touch") {
        pendingPointer = {
          id: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          clientX: event.clientX,
          clientY: event.clientY,
        };
        touchTimer = scheduleTimer(() => {
          touchTimer = null;
          if (!pendingPointer || isParentDisabled(parent)) return;
          launchWave(pendingPointer.clientX, pendingPointer.clientY);
        }, TOUCH_DELAY_MS);
        return;
      }

      pendingPointer = null;
      launchWave(event.clientX, event.clientY);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!pendingPointer || event.pointerId !== pendingPointer.id) return;
      const dx = event.clientX - pendingPointer.startX;
      const dy = event.clientY - pendingPointer.startY;
      if (dx * dx + dy * dy > TOUCH_MOVE_SLOP_SQ) {
        clearTouchTimer();
        pendingPointer = null;
      }
    };

    const onPointerUp = (event: PointerEvent) => {
      if (touchTimer !== null && pendingPointer && event.pointerId === pendingPointer.id) {
        const { clientX, clientY } = pendingPointer;
        clearTouchTimer();
        pendingPointer = null;
        if (!isParentDisabled(parent)) {
          launchWave(clientX, clientY);
          releaseActiveWave();
        }
        return;
      }
      if (pendingPointer && event.pointerId === pendingPointer.id) {
        pendingPointer = null;
      }
      releaseActiveWave();
    };

    const onPointerCancelOrLeave = () => {
      clearTouchTimer();
      pendingPointer = null;
      releaseActiveWave();
    };

    const passive: AddEventListenerOptions = { passive: true };
    parent.addEventListener("pointerdown", onPointerDown, passive);
    parent.addEventListener("pointermove", onPointerMove, passive);
    parent.addEventListener("pointerup", onPointerUp, passive);
    parent.addEventListener("pointercancel", onPointerCancelOrLeave, passive);
    parent.addEventListener("pointerleave", onPointerCancelOrLeave, passive);

    return () => {
      parent.removeEventListener("pointerdown", onPointerDown);
      parent.removeEventListener("pointermove", onPointerMove);
      parent.removeEventListener("pointerup", onPointerUp);
      parent.removeEventListener("pointercancel", onPointerCancelOrLeave);
      parent.removeEventListener("pointerleave", onPointerCancelOrLeave);
      clearTouchTimer();
      trackedTimers.forEach((id) => window.clearTimeout(id));
      trackedTimers.clear();
      trackedWaves.forEach((wave) => {
        if (wave.parentNode === host) host.removeChild(wave);
      });
      trackedWaves.clear();
      activeWave = null;
      pendingPointer = null;
    };
  }, [enabled, disabled]);

  if (!enabled) return null;

  return (
    <span
      ref={hostRef}
      className={className ? `md3-ripple-host ${className}` : "md3-ripple-host"}
      aria-hidden="true"
    />
  );
}
