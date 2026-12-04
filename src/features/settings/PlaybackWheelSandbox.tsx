import { useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { tr } from "../../shared/i18n";
import { getHapticLevel, triggerHaptic } from "../../shared/lib/haptics";
import { wheelSectors, type WheelAction, type WheelSlot } from "../../shared/model/playbackWheel";
import {
  computeAdaptiveWheelLayout, hitTestWheelLayout,
  type WheelAdaptiveLayout,
} from "../../shared/model/playbackWheelLayout";
import type { PlaybackWheelHaptics } from "../../shared/model/playbackWheelPreferences";
import PlaybackWheelDial, { wheelActionLabel } from "../playback/PlaybackWheelDial";

type ActiveTrial = {
  pointerId: number;
  box: DOMRect;
  origin: { x: number; y: number };
  layout: WheelAdaptiveLayout;
  selectedIndex: number | null;
  selectedRing: 0 | 1 | null;
  pointerAngle: number | null;
  pointerProgress: number | null;
  pointerDistance: number | null;
};

type LastResult = {
  shapeLabel: string;
  actionLabel: string;
};

function describeLayoutShape(layout: WheelAdaptiveLayout, preferredSize: number): string {
  if (layout.shape === "corner") return layout.dualRing ? tr("角落双弧") : tr("角落扇形");
  if (layout.shape === "edge") return tr("贴边半圆");
  return layout.outerRadius * 2 < preferredSize - 4 ? tr("缩盘整圆") : tr("中央整圆");
}

/** Interactive press-and-drag sandbox running the real adaptive wheel layout engine inside Settings. */
export default function PlaybackWheelSandbox({
  slots,
  wheelSize,
  transparency,
  haptics,
}: {
  slots: WheelSlot[];
  wheelSize: number;
  transparency: number;
  haptics: PlaybackWheelHaptics;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const trialRef = useRef<ActiveTrial | null>(null);
  const [trial, setTrial] = useState<ActiveTrial | null>(null);
  const [result, setResult] = useState<LastResult | null>(null);
  const sectors = wheelSectors(slots);

  const pulse = (kind: "tick" | "medium") => {
    if (haptics === "off") return;
    triggerHaptic(kind, haptics === "app" ? getHapticLevel() : haptics);
  };

  const onDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || !stageRef.current || sectors.length === 0) return;
    event.preventDefault();
    const box = stageRef.current.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    const x = event.clientX - box.left;
    const y = event.clientY - box.top;
    const layout = computeAdaptiveWheelLayout(
      { x, y, width: box.width, height: box.height },
      sectors,
      { top: 0, right: 0, bottom: 0, left: 0 },
      { wheelSize, edgeMode: "adaptive" },
    );
    const next: ActiveTrial = {
      pointerId: event.pointerId,
      box,
      origin: { x, y },
      layout,
      selectedIndex: null,
      selectedRing: null,
      pointerAngle: null,
      pointerProgress: null,
      pointerDistance: null,
    };
    trialRef.current = next;
    setTrial(next);
    setResult(null);
    pulse("medium");
  };

  const onMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = trialRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const x = event.clientX - active.box.left;
    const y = event.clientY - active.box.top;
    const ref = active.layout.centeredOnFinger ? active.layout.dialCenter : active.origin;
    const dx = x - ref.x;
    const dy = y - ref.y;
    const distance = Math.hypot(dx, dy);
    const hit = hitTestWheelLayout(active.layout, dx, dy, active.selectedIndex, active.selectedRing);
    const rawAngle = distance >= active.layout.selectRadius ? Math.atan2(dx, -dy) * 180 / Math.PI : null;
    const selectedIndex = hit?.index ?? null;
    const selectedRing = hit?.ring ?? null;
    const pointerAngle = rawAngle !== null && (active.layout.shape === "full" || hit) ? Math.round(rawAngle / 2) * 2 : null;
    const progressStart = active.layout.dualRing && selectedRing === 1 && active.layout.ringSplitRadius !== null
      ? active.layout.ringSplitRadius
      : active.layout.selectRadius;
    const progressSpan = Math.max(1, active.layout.latchRadius - progressStart);
    const pointerProgress = pointerAngle !== null
      ? Math.max(0, Math.min(1, (distance - progressStart) / progressSpan))
      : null;
    const pointerDistance = pointerAngle !== null ? Math.round(distance) : null;

    if (selectedIndex !== active.selectedIndex && hit) pulse("tick");
    const updated: ActiveTrial = {
      ...active,
      selectedIndex,
      selectedRing,
      pointerAngle,
      pointerProgress,
      pointerDistance,
    };
    trialRef.current = updated;
    setTrial(updated);
  };

  const end = (event: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const active = trialRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    trialRef.current = null;
    setTrial(null);
    if (cancelled) return;
    const chosen = active.selectedIndex !== null
      ? active.layout.sectors.find(sector => sector.index === active.selectedIndex)
      : undefined;
    const actionLabel = chosen ? wheelActionLabel(chosen.action as WheelAction) : tr("已取消");
    if (chosen) pulse("medium");
    setResult({
      shapeLabel: describeLayoutShape(active.layout, wheelSize),
      actionLabel,
    });
  };

  const activeShapeLabel = trial ? describeLayoutShape(trial.layout, wheelSize) : null;

  return (
    <div
      ref={stageRef}
      className="ios-wheel-sandbox"
      data-active={Boolean(trial) || undefined}
      role="application"
      aria-label={tr("交互试划区")}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={event => end(event, false)}
      onPointerCancel={event => end(event, true)}
      onLostPointerCapture={event => end(event, true)}
    >
      <div className="ios-wheel-sandbox-guides" aria-hidden="true">
        <span className="ios-wheel-sandbox-corner is-tl" />
        <span className="ios-wheel-sandbox-corner is-tr" />
        <span className="ios-wheel-sandbox-corner is-bl" />
        <span className="ios-wheel-sandbox-corner is-br" />
        <span className="ios-wheel-sandbox-center-dot" />
      </div>

      {!trial && (
        <div className="ios-wheel-sandbox-hint" aria-live="polite">
          {sectors.length === 0 ? (
            <span>{tr("请先绑定至少一个轮盘动作")}</span>
          ) : result ? (
            <>
              <span className="ios-wheel-sandbox-badge">{result.shapeLabel}</span>
              <strong>{result.actionLabel}</strong>
            </>
          ) : (
            <span>{tr("按住中央、边缘或角落拖动试划")}</span>
          )}
        </div>
      )}

      {trial && (
        <>
          <span className="ios-wheel-sandbox-live-tag" aria-live="polite">{activeShapeLabel}</span>
          <div
            className="playback-wheel-dial"
            data-box-positioned="true"
            data-shape={trial.layout.shape}
            data-dual-ring={trial.layout.dualRing || undefined}
            style={{
              "--wheel-box-left": `${trial.layout.box.left}px`,
              "--wheel-box-top": `${trial.layout.box.top}px`,
              "--wheel-box-width": `${trial.layout.box.width}px`,
              "--wheel-box-height": `${trial.layout.box.height}px`,
              "--wheel-origin-x": `${trial.layout.originInBox.x}px`,
              "--wheel-origin-y": `${trial.layout.originInBox.y}px`,
            } as CSSProperties}
          >
            <PlaybackWheelDial
              sectors={sectors}
              layout={trial.layout}
              selectedIndex={trial.selectedIndex}
              pointerAngle={trial.pointerAngle}
              pointerProgress={trial.pointerProgress}
              pointerDistance={trial.pointerDistance}
              transparency={transparency}
            />
          </div>
        </>
      )}
    </div>
  );
}
