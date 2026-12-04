import { useRef, useState, type RefObject } from "react";
import { fmtTime } from "../../shared/api/api";
import { wheelSectors, type WheelAction, type WheelSector, type WheelSlot } from "../../shared/model/playbackWheel";
import {
  computeAdaptiveWheelLayout, hitTestWheelLayout, isContinuousWheelAction,
  WHEEL_LATCH_DISTANCE, WHEEL_SELECT_DISTANCE,
  type WheelAdaptiveLayout, type WheelSafeInsets,
} from "../../shared/model/playbackWheelLayout";
import type { PlaybackWheelEdgeMode, PlaybackWheelHaptics } from "../../shared/model/playbackWheelPreferences";
import type { PlaybackClock, VideoHandle } from "../playback";
import { clampGestureSeek, moveSpeedHold, startSpeedHold, TAP_JUMP_SECS, type HoldPoint, type MobileGestureCue, type SpeedHold } from "./mobileHold";
import { triggerHaptic, type HapticKind } from "../../shared/lib/haptics";

export type { WheelSafeInsets };

export type WheelPlaybackOptions = {
  enabled?: boolean;
  slots: WheelSlot[];
  haptics: PlaybackWheelHaptics;
  wheelSize?: number;
  edgeMode?: PlaybackWheelEdgeMode;
  rotated?: boolean;
  bottomInset?: number;
  setVolume: (volume: number) => void;
  setRate: (rate: number) => void;
  shortcuts: Partial<Record<WheelAction, () => void>>;
};

type VolumeAdjustment = {
  action: "volume";
  value: number;
  startVolume: number;
  initial: number;
  muted: boolean;
  latchPoint: HoldPoint;
  anchorPoint: HoldPoint;
  armed: boolean;
  lastTickStep: number;
};

type SeekAdjustment = {
  action: "seek";
  value: number;
  initial: number;
  latchPoint: HoldPoint;
  anchorPoint: HoldPoint;
  armed: boolean;
  lastTickStep: number;
};

type RateAdjustment = {
  action: "rate";
  hold: SpeedHold;
  rates: number[];
  initialStep: number;
  latchPoint: HoldPoint;
  tuning: boolean;
};

type Adjustment =
  | VolumeAdjustment
  | SeekAdjustment
  | RateAdjustment;

type Session = {
  origin: HoldPoint;
  layout: WheelAdaptiveLayout;
  dialCenter: { x: number; y: number };
  wheelSize: number;
  safe: WheelSafeInsets;
  sectors: WheelSector[];
  video: HTMLVideoElement;
  selectedIndex: number | null;
  selectedRing: 0 | 1 | null;
  pointerAngle: number | null;
  pointerProgress: number | null;
  pointerDistance: number | null;
  haptics: PlaybackWheelHaptics;
  lastPulse: number;
  adjustment?: Adjustment;
};

export type WheelDisplay = {
  sectors: WheelSector[];
  layout: WheelAdaptiveLayout;
  origin: HoldPoint;
  dialCenter: { x: number; y: number };
  wheelSize: number;
  safeInsets: WheelSafeInsets;
  stageSize: { width: number; height: number };
  selectedIndex: number | null;
  pointerAngle?: number | null;
  pointerProgress?: number | null;
  pointerDistance?: number | null;
  adjustment?: { action: Exclude<Adjustment["action"], "rate">; value: string; armed: boolean };
  speedCue?: Extract<MobileGestureCue, { kind: "fast" }>;
};

const SELECT_DISTANCE = WHEEL_SELECT_DISTANCE;
const LATCH_DISTANCE = WHEEL_LATCH_DISTANCE;
const DEADZONE_PIXELS = 18;
const WHEEL_HAPTIC_INTERVAL_MS = 45;
const RATE_STEPS = [0.75, 1, 1.25, 1.5, 2, 2.5, 3];
const RATE_STEPS_DESCENDING = [...RATE_STEPS].reverse();

const clampVolume = (volume: number) => Math.max(0, Math.min(1, volume));

function readCssPx(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  return /^-?\d+(\.\d+)?px$/.test(trimmed) ? parseFloat(trimmed) : null;
}

function measureStageSafeInsets(video: HTMLVideoElement, rotated: boolean, bottomInset: number): WheelSafeInsets {
  const root = video.closest(".player-root") ?? document.documentElement;
  const style = getComputedStyle(root);
  let top = readCssPx(style.getPropertyValue("--sat"));
  let right = readCssPx(style.getPropertyValue("--sar"));
  let bottom = readCssPx(style.getPropertyValue("--sab"));
  let left = readCssPx(style.getPropertyValue("--sal"));

  if (top === null || right === null || bottom === null || left === null) {
    const probe = document.createElement("div");
    probe.style.cssText =
      "position:absolute;inset:0;visibility:hidden;pointer-events:none;" +
      "padding:var(--sat,0px) var(--sar,0px) var(--sab,0px) var(--sal,0px);";
    root.appendChild(probe);
    const computed = getComputedStyle(probe);
    top = parseFloat(computed.paddingTop) || 0;
    right = parseFloat(computed.paddingRight) || 0;
    bottom = parseFloat(computed.paddingBottom) || 0;
    left = parseFloat(computed.paddingLeft) || 0;
    probe.remove();
  }

  return rotated
    ? { top: right, right: bottom, bottom: left, left: top }
    : { top, right, bottom: bottom + bottomInset, left };
}

function availableTravel(pt: HoldPoint, ux: number, uy: number, safe: WheelSafeInsets): number {
  const minX = safe.left;
  const maxX = Math.max(minX, pt.width - safe.right);
  const minY = safe.top;
  const maxY = Math.max(minY, pt.height - safe.bottom);
  let t = Infinity;
  if (ux > 1e-4) t = Math.min(t, Math.max(0, maxX - pt.x) / ux);
  else if (ux < -1e-4) t = Math.min(t, Math.max(0, pt.x - minX) / -ux);
  if (uy > 1e-4) t = Math.min(t, Math.max(0, maxY - pt.y) / uy);
  else if (uy < -1e-4) t = Math.min(t, Math.max(0, pt.y - minY) / -uy);
  return Number.isFinite(t) ? t : Math.max(pt.width, pt.height);
}

function edgeThresholds(origin: HoldPoint, dx: number, dy: number, distance: number, safe: WheelSafeInsets) {
  if (distance < 1e-4) return { select: SELECT_DISTANCE, latch: LATCH_DISTANCE };
  const avail = availableTravel(origin, dx / distance, dy / distance, safe);
  const select = avail < 16
    ? Math.max(2, Math.round(avail * 0.25))
    : avail < SELECT_DISTANCE * 2.2
      ? Math.min(SELECT_DISTANCE, Math.max(5, Math.round(avail * 0.35)))
      : SELECT_DISTANCE;
  const latch = avail < 16
    ? Math.max(4, Math.round(avail * 0.48))
    : avail < 22
      ? Math.max(8, Math.round(avail * 0.55))
      : avail < LATCH_DISTANCE * 1.45
        ? Math.min(LATCH_DISTANCE, Math.max(11, Math.round(avail * 0.68)))
        : LATCH_DISTANCE;
  return { select, latch };
}

function axisDeadzone(latchPoint: HoldPoint, delta: number, axis: "x" | "y", safe: WheelSafeInsets) {
  if (Math.abs(delta) < 1e-4) return DEADZONE_PIXELS;
  const dir = delta > 0 ? 1 : -1;
  const avail = axis === "x"
    ? availableTravel(latchPoint, dir, 0, safe)
    : availableTravel(latchPoint, 0, dir, safe);
  if (avail < 24) {
    return avail <= 12
      ? Math.max(1, Math.round(avail * 0.16))
      : Math.max(2, Math.round(avail * 0.25));
  }
  return avail < DEADZONE_PIXELS * 2 ? Math.min(DEADZONE_PIXELS, Math.max(6, Math.round(avail * 0.35))) : DEADZONE_PIXELS;
}

function feedback(session: Session, kind: HapticKind) {
  if (session.haptics === "off") return;
  const now = performance.now();
  if (kind !== "medium" && now - session.lastPulse < WHEEL_HAPTIC_INTERVAL_MS) return;
  session.lastPulse = now;
  triggerHaptic(kind, session.haptics === "app" ? undefined : session.haptics);
}

function sessionThresholds(session: Session, dx: number, dy: number, distance: number) {
  if (session.layout.centeredOnFinger) {
    return { select: session.layout.selectRadius, latch: session.layout.latchRadius };
  }
  return edgeThresholds(session.origin, dx, dy, distance, session.safe);
}

function gestureDelta(session: Session, point: HoldPoint) {
  const ref = session.layout.centeredOnFinger ? session.layout.dialCenter : session.origin;
  const dx = point.x - ref.x;
  const dy = point.y - ref.y;
  return { dx, dy, distance: Math.hypot(dx, dy) };
}

function selectedSector(session: Session, point: HoldPoint) {
  const { dx, dy, distance } = gestureDelta(session, point);
  const { select } = sessionThresholds(session, dx, dy, distance);
  return hitTestWheelLayout(session.layout, dx, dy, session.selectedIndex, session.selectedRing, select);
}

export function usePlaybackWheelGesture(
  options: WheelPlaybackOptions | undefined,
  videoRef: RefObject<VideoHandle | null>,
  playbackClock: PlaybackClock,
  effectiveRate: number,
  setTemporaryRate: (rate: number) => void,
  lockRate: (rate: number) => void,
) {
  const latest = useRef(options);
  latest.current = options;
  const current = useRef<Session | null>(null);
  const [display, setDisplay] = useState<WheelDisplay | null>(null);

  const start = (origin: HoldPoint) => {
    const config = latest.current;
    const handle = videoRef.current;
    const video = handle?.el();
    if (!config || !video || !handle?.isActive()) return false;
    const sectors = wheelSectors(config.slots);
    if (!sectors.length) return false;
    const safe = measureStageSafeInsets(video, config.rotated ?? false, config.bottomInset ?? 0);
    const layout = computeAdaptiveWheelLayout(origin, sectors, safe, {
      wheelSize: config.wheelSize,
      edgeMode: config.edgeMode,
    });
    const { dialCenter, wheelSize } = layout;
    const session: Session = {
      origin,
      layout,
      dialCenter,
      wheelSize,
      safe,
      sectors,
      video,
      selectedIndex: null,
      selectedRing: null,
      pointerAngle: null,
      pointerProgress: null,
      pointerDistance: null,
      haptics: config.haptics,
      lastPulse: -Infinity,
    };
    current.current = session;
    setDisplay({
      origin,
      layout,
      dialCenter,
      wheelSize,
      safeInsets: safe,
      stageSize: { width: origin.width, height: origin.height },
      sectors,
      selectedIndex: null,
      pointerAngle: null,
      pointerProgress: null,
      pointerDistance: null,
    });
    feedback(session, "medium");
    return true;
  };

  const move = (point: HoldPoint) => {
    const session = current.current;
    const config = latest.current;
    if (!session || !config) return;
    const { origin, layout, dialCenter, wheelSize, safe, sectors, video } = session;
    const stageSize = { width: origin.width, height: origin.height };
    const { dx, dy, distance } = gestureDelta(session, point);

    if (!session.adjustment) {
      const thresholds = sessionThresholds(session, dx, dy, distance);
      const sector = hitTestWheelLayout(layout, dx, dy, session.selectedIndex, session.selectedRing, thresholds.select);
      const rawAngle = distance >= thresholds.select ? Math.atan2(dx, -dy) * 180 / Math.PI : null;
      const selectedIndex = sector?.index ?? null;
      const selectedRing = sector?.ring ?? null;
      const pointerAngle = rawAngle !== null && (layout.shape === "full" || sector) ? Math.round(rawAngle / 2) * 2 : null;
      const progressStart = layout.dualRing && selectedRing === 1 && layout.ringSplitRadius !== null
        ? layout.ringSplitRadius
        : thresholds.select;
      const progressSpan = Math.max(1, thresholds.latch - progressStart);
      const pointerProgress = pointerAngle !== null
        ? Math.max(0, Math.min(1, (distance - progressStart) / progressSpan))
        : null;
      const pointerDistance = pointerAngle !== null ? Math.round(distance) : null;

      if (
        selectedIndex !== session.selectedIndex
        || selectedRing !== session.selectedRing
        || pointerAngle !== session.pointerAngle
        || Math.abs((pointerProgress ?? -1) - (session.pointerProgress ?? -1)) >= 0.08
        || Math.abs((pointerDistance ?? -1) - (session.pointerDistance ?? -1)) >= 6
      ) {
        const changedSector = selectedIndex !== session.selectedIndex;
        session.selectedIndex = selectedIndex;
        session.selectedRing = selectedRing;
        session.pointerAngle = pointerAngle;
        session.pointerProgress = pointerProgress;
        session.pointerDistance = pointerDistance;
        setDisplay({
          origin,
          layout,
          dialCenter,
          wheelSize,
          safeInsets: safe,
          stageSize,
          sectors,
          selectedIndex,
          pointerAngle,
          pointerProgress,
          pointerDistance,
        });
        if (changedSector && sector) feedback(session, "tick");
      }

      // Enter continuous control sector when passing layout-aware latch threshold
      if (sector && isContinuousWheelAction(sector.action) && distance >= thresholds.latch) {
        switch (sector.action) {
          case "volume": {
            const initialVol = video.muted ? 0 : video.volume;
            session.adjustment = {
              action: "volume",
              value: initialVol,
              startVolume: initialVol,
              initial: video.volume,
              muted: video.muted,
              latchPoint: point,
              anchorPoint: point,
              armed: false,
              lastTickStep: Math.round(initialVol * 20),
            };
            break;
          }
          case "seek":
            if (Number.isFinite(video.duration) && video.duration > 0) {
              session.adjustment = {
                action: "seek",
                value: video.currentTime,
                initial: video.currentTime,
                latchPoint: point,
                anchorPoint: point,
                armed: false,
                lastTickStep: Math.floor(video.currentTime / 5),
              };
            }
            break;
          case "rate": {
            const rates = [...new Set([...RATE_STEPS, effectiveRate])].sort((a, b) => a - b);
            const step = rates.indexOf(effectiveRate);
            session.adjustment = {
              action: "rate",
              rates,
              initialStep: step,
              hold: startSpeedHold(point, step),
              latchPoint: point,
              tuning: false,
            };
            break;
          }
        }

        if (session.adjustment) {
          feedback(session, "medium");
        }
      }
    }

    const adjustment = session.adjustment;
    if (!adjustment) return;

    let value: string;
    let armed = false;

    switch (adjustment.action) {
      case "volume": {
        if (!adjustment.armed) {
          const dyLatch = point.y - adjustment.latchPoint.y;
          const deadzone = axisDeadzone(adjustment.latchPoint, dyLatch, "y", safe);
          if (Math.abs(dyLatch) >= deadzone) {
            adjustment.armed = true;
            adjustment.anchorPoint = { ...point, y: adjustment.latchPoint.y + Math.sign(dyLatch) * deadzone };
            feedback(session, "tick");
          }
        }
        armed = adjustment.armed;
        if (adjustment.armed) {
          const deltaY = adjustment.anchorPoint.y - point.y;
          const nominalRangePx = Math.max(180, Math.min(point.height * 0.45, 260));
          const availAnchor = deltaY >= 0
            ? Math.max(0, adjustment.anchorPoint.y - safe.top)
            : Math.max(0, point.height - safe.bottom - adjustment.anchorPoint.y);
          const rangePx = availAnchor < 24
            ? Math.max(12, availAnchor * 1.5)
            : availAnchor < nominalRangePx * 0.7
              ? Math.min(nominalRangePx, Math.max(36, availAnchor * 1.35))
              : nominalRangePx;
          const next = clampVolume(adjustment.startVolume + deltaY / rangePx);
          if (next === 0 || next === 1) {
            adjustment.startVolume = next;
            adjustment.anchorPoint = point;
          }
          if (next !== adjustment.value) {
            video.volume = next;
            video.muted = next === 0;
            adjustment.value = next;
            const step = Math.round(next * 20);
            if (step !== adjustment.lastTickStep) {
              adjustment.lastTickStep = step;
              feedback(session, "tick");
            }
          }
        }
        value = `${Math.round(adjustment.value * 100)}%`;
        break;
      }
      case "seek": {
        if (!adjustment.armed) {
          const dxLatch = point.x - adjustment.latchPoint.x;
          const deadzone = axisDeadzone(adjustment.latchPoint, dxLatch, "x", safe);
          if (Math.abs(dxLatch) >= deadzone) {
            adjustment.armed = true;
            adjustment.anchorPoint = { ...point, x: adjustment.latchPoint.x + Math.sign(dxLatch) * deadzone };
            feedback(session, "tick");
          }
        }
        armed = adjustment.armed;
        if (adjustment.armed && Number.isFinite(video.duration) && video.duration > 0) {
          const deltaX = point.x - adjustment.anchorPoint.x;
          const nominalSpan = Math.max(point.width * 0.75, 200);
          const availAnchor = deltaX >= 0
            ? Math.max(0, point.width - safe.right - adjustment.anchorPoint.x)
            : Math.max(0, adjustment.anchorPoint.x - safe.left);
          const spanWidth = availAnchor < 24
            ? Math.max(12, availAnchor * 1.6)
            : availAnchor < nominalSpan * 0.55
              ? Math.min(nominalSpan, Math.max(36, availAnchor * 1.6))
              : nominalSpan;
          const maxOffsetSec = Math.min(Math.max(video.duration, 30), 180);
          const offset = deltaX * maxOffsetSec / spanWidth;
          const target = clampGestureSeek(adjustment.initial + offset, video.duration);
          adjustment.value = target;
          const step = Math.floor(target / 5);
          if (step !== adjustment.lastTickStep) {
            adjustment.lastTickStep = step;
            feedback(session, "tick");
          }
        }
        value = fmtTime(adjustment.value);
        break;
      }
      case "rate": {
        const before = adjustment.hold;
        const dxLatch = point.x - adjustment.latchPoint.x;
        const availDir = dxLatch >= 0
          ? availableTravel(adjustment.latchPoint, 1, 0, safe)
          : availableTravel(adjustment.latchPoint, -1, 0, safe);
        const baseDeadzone = axisDeadzone(adjustment.latchPoint, dxLatch, "x", safe);
        const deadzone = availDir < 24
          ? 0
          : availDir < 64
            ? Math.min(baseDeadzone, Math.round((availDir - 24) * 0.45))
            : baseDeadzone;
        const startsTuning = !adjustment.tuning && Math.abs(dxLatch) >= Math.max(0.5, deadzone);
        const anchor = adjustment.latchPoint.x + Math.sign(dxLatch) * deadzone;
        const detent = startsTuning && deadzone > 0
          ? { ...before, anchorX: anchor, extremeX: anchor }
          : before;
        const notchPx = availDir < 64 ? Math.max(3, Math.round(availDir * 0.45)) : undefined;
        const lastStep = adjustment.rates.length - 1;
        const hold = moveSpeedHold(detent, point, lastStep, adjustment.tuning || startsTuning, notchPx);
        adjustment.hold = hold;
        const rate = adjustment.rates[hold.step];
        const changed = hold.step !== before.step;
        if (changed) setTemporaryRate(hold.step === adjustment.initialStep ? 0 : rate);
        if ((hold.armed && !before.armed) || changed || (startsTuning && !hold.approachingLock)) {
          feedback(session, "tick");
        }
        if (!hold.approachingLock && startsTuning) adjustment.tuning = true;
        setDisplay(prev => prev?.speedCue?.rate === rate && prev.speedCue.armed === hold.armed ? prev : {
          origin,
          layout,
          dialCenter,
          wheelSize,
          safeInsets: safe,
          stageSize,
          sectors,
          selectedIndex: session.selectedIndex,
          speedCue: { kind: "fast", rate, armed: hold.armed, canDecrease: hold.step > 0, canIncrease: hold.step < lastStep },
        });
        return;
      }
    }

    setDisplay(prev => {
      if (prev?.adjustment?.value === value && prev.adjustment.armed === armed && prev.selectedIndex === session.selectedIndex) {
        return prev;
      }
      return {
        origin,
        layout,
        dialCenter,
        wheelSize,
        safeInsets: safe,
        stageSize,
        sectors,
        selectedIndex: session.selectedIndex,
        adjustment: { action: adjustment.action, value, armed },
      };
    });
  };

  const finish = (cancelled: boolean, point?: HoldPoint) => {
    const session = current.current;
    if (!session) return;
    const config = latest.current;
    const handle = videoRef.current;
    const video = session.video;
    const sameVideo = video === handle?.el();
    const commit = !cancelled && config && handle?.isActive() && sameVideo && !document.hidden;

    if (commit && point && session.adjustment) {
      move(point);
    }

    const adjustment = session.adjustment;
    current.current = null;
    setDisplay(null);

    if (adjustment?.action === "volume") {
      if (commit && adjustment.armed && adjustment.value !== (adjustment.muted ? 0 : adjustment.initial)) {
        config.setVolume(adjustment.value);
        feedback(session, "medium");
      } else if (sameVideo) {
        video.volume = adjustment.initial;
        video.muted = adjustment.muted;
      }
    }

    if (adjustment?.action === "rate") {
      if (commit && adjustment.hold.armed) {
        const { step } = adjustment.hold;
        const rate = adjustment.rates[step];
        if (step !== adjustment.initialStep || rate !== 1) {
          lockRate(rate);
          feedback(session, "medium");
        }
      }
      setTemporaryRate(0);
    }

    if (!commit || !handle) return;

    const seek = (time: number) => {
      if (!Number.isFinite(video.duration) || video.duration <= 0) return false;
      const target = clampGestureSeek(time, video.duration);
      if (Math.abs(target - video.currentTime) < 0.05) return false;
      try { handle.seek(target, "mobile_wheel"); } catch { return false; }
      playbackClock.publish(target);
      return true;
    };

    if (adjustment) {
      if (adjustment.action === "seek" && adjustment.armed && Math.abs(adjustment.value - adjustment.initial) >= 0.05) {
        if (seek(adjustment.value)) feedback(session, "medium");
      }
      return;
    }

    const action = point && selectedSector(session, point)?.action;
    if (!action) return;

    switch (action) {
      case "volumeUp":
      case "volumeDown": {
        const volume = video.muted ? 0 : video.volume;
        const next = clampVolume(volume + (action === "volumeUp" ? 0.05 : -0.05));
        if (next !== volume) {
          feedback(session, "medium");
          config.setVolume(next);
        }
        break;
      }
      case "seekBack":
        if (seek(video.currentTime - TAP_JUMP_SECS)) feedback(session, "medium");
        break;
      case "seekForward":
        if (seek(video.currentTime + TAP_JUMP_SECS)) feedback(session, "medium");
        break;
      case "replay":
        if (seek(0)) feedback(session, "medium");
        break;
      case "rateDown":
      case "rateUp": {
        const next = action === "rateUp"
          ? RATE_STEPS.find(rate => rate > effectiveRate)
          : RATE_STEPS_DESCENDING.find(rate => rate < effectiveRate);
        if (next !== undefined) {
          feedback(session, "medium");
          config.setRate(next);
        }
        break;
      }
      default: {
        const shortcut = config.shortcuts[action];
        if (shortcut) {
          feedback(session, "medium");
          shortcut();
        }
      }
    }
  };

  return { display, start, move, finish };
}
