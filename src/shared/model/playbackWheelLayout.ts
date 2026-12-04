import { wheelSectors, type WheelAction, type WheelSector, type WheelSlot } from "./playbackWheel";
import {
  DEFAULT_WHEEL_EDGE_MODE, DEFAULT_WHEEL_SIZE, normalizeWheelEdgeMode, normalizeWheelSize,
  type PlaybackWheelEdgeMode,
} from "./playbackWheelPreferences";

export type WheelSafeInsets = { top: number; right: number; bottom: number; left: number };
export type WheelOriginPoint = { x: number; y: number; width: number; height: number };
export type WheelShapeKind = "full" | "edge" | "corner";
export type WheelEdgeSide = "left" | "right" | "top" | "bottom";
export type WheelCornerId = "top-left" | "top-right" | "bottom-right" | "bottom-left";
export type WheelPreviewPose = "full" | WheelEdgeSide | WheelCornerId;

export type WheelLayoutSector = {
  index: number;
  action: WheelAction;
  ring: 0 | 1;
  /** Clockwise degrees with 0° = 12 o'clock; end > start. */
  start: number;
  end: number;
  angle: number;
  innerRadius: number;
  outerRadius: number;
  continuous: boolean;
};

export type WheelAdaptiveLayout = {
  shape: WheelShapeKind;
  edge?: WheelEdgeSide;
  corner?: WheelCornerId;
  dialCenter: { x: number; y: number };
  outerRadius: number;
  innerRadius: number;
  box: { left: number; top: number; width: number; height: number };
  originInBox: { x: number; y: number };
  wheelSize: number;
  arcStart: number;
  arcEnd: number;
  inwardAngle: number;
  dualRing: boolean;
  ringSplitRadius: number | null;
  selectRadius: number;
  latchRadius: number;
  sectors: WheelLayoutSector[];
  centeredOnFinger: boolean;
};

export const WHEEL_STAGE_MARGIN = 8;
export const WHEEL_MIN_FULL_RADIUS = 86;
export const WHEEL_FALLBACK_MIN_RADIUS = 60;
export const WHEEL_SELECT_DISTANCE = 16;
export const WHEEL_LATCH_DISTANCE = 46;
export const WHEEL_SECTOR_HYSTERESIS_DEG = 3.5;
const RING_HYSTERESIS_PX = 6;
const EDGE_ANGLE_CUSHION_DEG = 18;
const CONTINUOUS_ACTIONS: ReadonlySet<WheelAction> = new Set(["volume", "seek", "rate"]);

function wrapAngle(angle: number): number {
  const rem = angle % 360;
  return rem < 0 ? rem + 360 : rem;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function isContinuousWheelAction(action: WheelAction): boolean {
  return CONTINUOUS_ACTIONS.has(action);
}

/**
 * Sort 360° sectors clockwise starting from the opposite (blocked-wall) midpoint so that
 * folding into an open 180° edge or 90° corner preserves intuitive top/bottom/left/right hemisphere order.
 */
function orderSectorsForInwardArc(sectors: readonly WheelSector[], inwardAngle: number): WheelSector[] {
  const wallMid = wrapAngle(inwardAngle + 180);
  return [...sectors].sort((a, b) => {
    const midA = wrapAngle(a.start + a.angle / 2 - wallMid);
    const midB = wrapAngle(b.start + b.angle / 2 - wallMid);
    return midA - midB || a.index - b.index;
  });
}

function distributeArcSectors(
  ordered: readonly WheelSector[],
  arcStart: number,
  arcSpan: number,
  ring: 0 | 1,
  innerRadius: number,
  outerRadius: number,
): WheelLayoutSector[] {
  const count = ordered.length;
  if (!count) return [];
  const minSlice = Math.min(arcSpan / count, Math.max(12, Math.min(20, arcSpan / (count + 0.5))));
  const extraPool = Math.max(0, arcSpan - minSlice * count);
  const weightSum = ordered.reduce((sum, s) => sum + Math.max(1, s.angle), 0);
  let cursor = arcStart;
  return ordered.map((sector, idx) => {
    const share = weightSum > 0 ? extraPool * (Math.max(1, sector.angle) / weightSum) : extraPool / count;
    const angle = idx === count - 1 ? arcStart + arcSpan - cursor : minSlice + share;
    const start = cursor;
    const end = start + angle;
    cursor = end;
    return {
      index: sector.index,
      action: sector.action,
      ring,
      start,
      end,
      angle,
      innerRadius,
      outerRadius,
      continuous: CONTINUOUS_ACTIONS.has(sector.action),
    };
  });
}

function partitionDualRing(ordered: readonly WheelSector[]): { inner: WheelSector[]; outer: WheelSector[] } {
  const continuous = ordered.filter(sector => CONTINUOUS_ACTIONS.has(sector.action));
  const nonContinuous = ordered.filter(sector => !CONTINUOUS_ACTIONS.has(sector.action));
  if (continuous.length <= 4 && nonContinuous.length > 0) {
    const maxNonContInner = Math.min(nonContinuous.length, Math.min(4, ordered.length - continuous.length));
    const innerCount = Math.min(maxNonContInner, Math.ceil(ordered.length / 2));
    const inner = nonContinuous.slice(0, innerCount);
    const innerIds = new Set(inner.map(sector => sector.index));
    const outer = ordered.filter(sector => !innerIds.has(sector.index));
    return { inner, outer };
  }
  const innerCount = Math.min(4, Math.floor(ordered.length / 2));
  return {
    inner: ordered.slice(0, innerCount),
    outer: ordered.slice(innerCount),
  };
}

function buildFullLayout(
  sectors: readonly WheelSector[],
  center: { x: number; y: number },
  outerRadius: number,
  centeredOnFinger: boolean,
): WheelAdaptiveLayout {
  const innerRadius = Math.max(24, Math.round(outerRadius * (41 / 117)));
  return {
    shape: "full",
    dialCenter: center,
    outerRadius,
    innerRadius,
    box: {
      left: center.x - outerRadius,
      top: center.y - outerRadius,
      width: outerRadius * 2,
      height: outerRadius * 2,
    },
    originInBox: { x: outerRadius, y: outerRadius },
    wheelSize: outerRadius * 2,
    arcStart: 0,
    arcEnd: 360,
    inwardAngle: 0,
    dualRing: false,
    ringSplitRadius: null,
    selectRadius: WHEEL_SELECT_DISTANCE,
    latchRadius: Math.min(WHEEL_LATCH_DISTANCE, Math.max(28, Math.round(outerRadius * 0.44))),
    sectors: sectors.map(sector => ({
      index: sector.index,
      action: sector.action,
      ring: 0,
      start: sector.start,
      end: sector.end,
      angle: sector.angle,
      innerRadius,
      outerRadius,
      continuous: CONTINUOUS_ACTIONS.has(sector.action),
    })),
    centeredOnFinger,
  };
}

function buildEdgeLayout(
  sectors: readonly WheelSector[],
  anchor: { x: number; y: number },
  edge: WheelEdgeSide,
  wallClear: number,
  openAvail: number,
  preferredRadius: number,
): WheelAdaptiveLayout {
  const arcMap: Record<WheelEdgeSide, { arcStart: number; arcEnd: number; inwardAngle: number }> = {
    left: { arcStart: 0, arcEnd: 180, inwardAngle: 90 },
    right: { arcStart: 180, arcEnd: 360, inwardAngle: 270 },
    top: { arcStart: 90, arcEnd: 270, inwardAngle: 180 },
    bottom: { arcStart: 270, arcEnd: 450, inwardAngle: 0 },
  };
  const { arcStart, arcEnd, inwardAngle } = arcMap[edge];
  const outerRadius = Math.max(92, Math.min(Math.round(preferredRadius * 1.16), 160, Math.floor(openAvail)));
  const innerRadius = Math.max(28, Math.round(outerRadius * 0.28));
  const backPad = Math.min(8, Math.max(0, Math.floor(wallClear)));

  let left: number;
  let top: number;
  let width: number;
  let height: number;
  switch (edge) {
    case "left":
      left = anchor.x - backPad;
      top = anchor.y - outerRadius;
      width = backPad + outerRadius;
      height = outerRadius * 2;
      break;
    case "right":
      left = anchor.x - outerRadius;
      top = anchor.y - outerRadius;
      width = outerRadius + backPad;
      height = outerRadius * 2;
      break;
    case "top":
      left = anchor.x - outerRadius;
      top = anchor.y - backPad;
      width = outerRadius * 2;
      height = backPad + outerRadius;
      break;
    case "bottom":
      left = anchor.x - outerRadius;
      top = anchor.y - outerRadius;
      width = outerRadius * 2;
      height = outerRadius + backPad;
      break;
  }

  const ordered = orderSectorsForInwardArc(sectors, inwardAngle);
  const laidOut = distributeArcSectors(ordered, arcStart, 180, 0, innerRadius, outerRadius);
  const latchRadius = Math.min(outerRadius - 10, Math.max(46, Math.round(innerRadius + (outerRadius - innerRadius) * 0.44)));

  return {
    shape: "edge",
    edge,
    dialCenter: anchor,
    outerRadius,
    innerRadius,
    box: { left, top, width, height },
    originInBox: { x: anchor.x - left, y: anchor.y - top },
    wheelSize: outerRadius * 2,
    arcStart,
    arcEnd,
    inwardAngle,
    dualRing: false,
    ringSplitRadius: null,
    selectRadius: WHEEL_SELECT_DISTANCE,
    latchRadius,
    sectors: laidOut,
    centeredOnFinger: true,
  };
}

function buildCornerLayout(
  sectors: readonly WheelSector[],
  anchor: { x: number; y: number },
  corner: WheelCornerId,
  clearXWall: number,
  clearYWall: number,
  openAvail: number,
  preferredRadius: number,
): WheelAdaptiveLayout {
  const cornerMap: Record<WheelCornerId, { arcStart: number; arcEnd: number; inwardAngle: number; leftBlocked: boolean; topBlocked: boolean }> = {
    "top-left": { arcStart: 90, arcEnd: 180, inwardAngle: 135, leftBlocked: true, topBlocked: true },
    "top-right": { arcStart: 180, arcEnd: 270, inwardAngle: 225, leftBlocked: false, topBlocked: true },
    "bottom-right": { arcStart: 270, arcEnd: 360, inwardAngle: 315, leftBlocked: false, topBlocked: false },
    "bottom-left": { arcStart: 0, arcEnd: 90, inwardAngle: 45, leftBlocked: true, topBlocked: false },
  };
  const { arcStart, arcEnd, inwardAngle, leftBlocked, topBlocked } = cornerMap[corner];
  const dualRing = sectors.length > 4;
  const ordered = orderSectorsForInwardArc(sectors, inwardAngle);

  const outerRadius = dualRing
    ? Math.max(122, Math.min(Math.round(preferredRadius * 1.48), 204, Math.floor(openAvail)))
    : Math.max(104, Math.min(Math.round(preferredRadius * 1.18), 164, Math.floor(openAvail)));
  const innerRadius = dualRing
    ? Math.max(26, Math.round(outerRadius * 0.21))
    : Math.max(28, Math.round(outerRadius * 0.27));
  const backPadX = Math.min(6, Math.max(0, Math.floor(clearXWall)));
  const backPadY = Math.min(6, Math.max(0, Math.floor(clearYWall)));

  const left = leftBlocked ? anchor.x - backPadX : anchor.x - outerRadius;
  const width = outerRadius + backPadX;
  const top = topBlocked ? anchor.y - backPadY : anchor.y - outerRadius;
  const height = outerRadius + backPadY;

  let laidOut: WheelLayoutSector[];
  let ringSplitRadius: number | null = null;
  let latchRadius: number;
  if (dualRing) {
    const ringGap = 4;
    const ring0Outer = Math.round(innerRadius + (outerRadius - innerRadius - ringGap) * 0.49);
    const ring1Inner = ring0Outer + ringGap;
    ringSplitRadius = ring0Outer + ringGap / 2;
    const { inner, outer } = partitionDualRing(ordered);
    laidOut = [
      ...distributeArcSectors(inner, arcStart, 90, 0, innerRadius, ring0Outer),
      ...distributeArcSectors(outer, arcStart, 90, 1, ring1Inner, outerRadius),
    ];
    latchRadius = Math.min(outerRadius - 6, ring1Inner + Math.max(24, Math.round((outerRadius - ring1Inner) * 0.45)));
  } else {
    laidOut = distributeArcSectors(ordered, arcStart, 90, 0, innerRadius, outerRadius);
    latchRadius = Math.min(outerRadius - 10, Math.max(46, Math.round(innerRadius + (outerRadius - innerRadius) * 0.44)));
  }

  return {
    shape: "corner",
    corner,
    dialCenter: anchor,
    outerRadius,
    innerRadius,
    box: { left, top, width, height },
    originInBox: { x: anchor.x - left, y: anchor.y - top },
    wheelSize: outerRadius * 2,
    arcStart,
    arcEnd,
    inwardAngle,
    dualRing,
    ringSplitRadius,
    selectRadius: dualRing ? Math.max(16, Math.round(innerRadius * 0.62)) : WHEEL_SELECT_DISTANCE,
    latchRadius,
    sectors: laidOut,
    centeredOnFinger: true,
  };
}

export function computeAdaptiveWheelLayout(
  origin: WheelOriginPoint,
  sectors: readonly WheelSector[],
  safe: WheelSafeInsets,
  options?: { wheelSize?: number; edgeMode?: PlaybackWheelEdgeMode },
): WheelAdaptiveLayout {
  const wheelSizePref = normalizeWheelSize(options?.wheelSize ?? DEFAULT_WHEEL_SIZE);
  const edgeMode = normalizeWheelEdgeMode(options?.edgeMode ?? DEFAULT_WHEEL_EDGE_MODE);

  const minX = safe.left + WHEEL_STAGE_MARGIN;
  const maxX = Math.max(minX, origin.width - safe.right - WHEEL_STAGE_MARGIN);
  const minY = safe.top + WHEEL_STAGE_MARGIN;
  const maxY = Math.max(minY, origin.height - safe.bottom - WHEEL_STAGE_MARGIN);
  const availW = Math.max(0, maxX - minX);
  const availH = Math.max(0, maxY - minY);
  const minDim = Math.min(availW, availH);
  const stageCapRadius = Math.max(WHEEL_FALLBACK_MIN_RADIUS, (Math.min(origin.width, origin.height) - 52) / 2);
  const preferredRadius = Math.min(wheelSizePref / 2, stageCapRadius);

  if (edgeMode === "clamp") {
    const radius = Math.max(WHEEL_FALLBACK_MIN_RADIUS, Math.min(preferredRadius, minDim / 2));
    const cx = availW >= radius * 2 ? clamp(origin.x, minX + radius, maxX - radius) : (minX + maxX) / 2;
    const cy = availH >= radius * 2 ? clamp(origin.y, minY + radius, maxY - radius) : (minY + maxY) / 2;
    return buildFullLayout(sectors, { x: cx, y: cy }, radius, false);
  }

  const anchor = {
    x: clamp(origin.x, minX, maxX),
    y: clamp(origin.y, minY, maxY),
  };
  const clearLeft = anchor.x - minX;
  const clearRight = maxX - anchor.x;
  const clearTop = anchor.y - minY;
  const clearBottom = maxY - anchor.y;
  const minClear = Math.min(clearLeft, clearRight, clearTop, clearBottom);

  // Mid-screen & moderately near edges: keep full 360° centered on the finger, shrinking smoothly to 172px.
  if (minClear >= WHEEL_MIN_FULL_RADIUS) {
    const radius = Math.max(WHEEL_MIN_FULL_RADIUS, Math.min(preferredRadius, minClear));
    return buildFullLayout(sectors, anchor, radius, true);
  }

  // Ultra-tiny container where opposite walls are both narrower than a full circle: gracefully center full dial.
  const tightLeft = clearLeft < WHEEL_MIN_FULL_RADIUS;
  const tightRight = clearRight < WHEEL_MIN_FULL_RADIUS;
  const tightTop = clearTop < WHEEL_MIN_FULL_RADIUS;
  const tightBottom = clearBottom < WHEEL_MIN_FULL_RADIUS;
  if ((tightLeft && tightRight) || (tightTop && tightBottom)) {
    const radius = Math.max(WHEEL_FALLBACK_MIN_RADIUS, Math.min(preferredRadius, minDim / 2));
    const cx = availW >= radius * 2 ? clamp(origin.x, minX + radius, maxX - radius) : (minX + maxX) / 2;
    const cy = availH >= radius * 2 ? clamp(origin.y, minY + radius, maxY - radius) : (minY + maxY) / 2;
    return buildFullLayout(sectors, { x: cx, y: cy }, radius, false);
  }

  const blockedX: "left" | "right" | null = tightLeft ? "left" : tightRight ? "right" : null;
  const blockedY: "top" | "bottom" | null = tightTop ? "top" : tightBottom ? "bottom" : null;

  if (blockedX && blockedY) {
    const corner: WheelCornerId = `${blockedY}-${blockedX}` as WheelCornerId;
    const clearXWall = blockedX === "left" ? clearLeft : clearRight;
    const clearYWall = blockedY === "top" ? clearTop : clearBottom;
    const openAvail = Math.min(
      blockedX === "left" ? clearRight : clearLeft,
      blockedY === "top" ? clearBottom : clearTop,
    );
    return buildCornerLayout(sectors, anchor, corner, clearXWall, clearYWall, openAvail, preferredRadius);
  }

  if (blockedX) {
    const openAvail = Math.min(blockedX === "left" ? clearRight : clearLeft, clearTop, clearBottom);
    return buildEdgeLayout(sectors, anchor, blockedX, blockedX === "left" ? clearLeft : clearRight, openAvail, preferredRadius);
  }

  const side: WheelEdgeSide = blockedY === "top" ? "top" : "bottom";
  const openAvail = Math.min(side === "top" ? clearBottom : clearTop, clearLeft, clearRight);
  return buildEdgeLayout(sectors, anchor, side, side === "top" ? clearTop : clearBottom, openAvail, preferredRadius);
}

/** Hit-test a pointer offset `(dx, dy)` relative to the layout's gesture origin with angular & radial hysteresis. */
export function hitTestWheelLayout(
  layout: WheelAdaptiveLayout,
  dx: number,
  dy: number,
  prevSelectedIndex: number | null,
  prevRing: 0 | 1 | null,
  selectThresholdOverride?: number,
): WheelLayoutSector | undefined {
  const distance = Math.hypot(dx, dy);
  const selectThreshold = selectThresholdOverride ?? layout.selectRadius;
  if (distance < selectThreshold || layout.sectors.length === 0) return undefined;

  const rawAngle = wrapAngle(Math.atan2(dx, -dy) * 180 / Math.PI);
  let targetRing: 0 | 1 = 0;
  if (layout.dualRing && layout.ringSplitRadius !== null) {
    targetRing = prevRing === 1
      ? (distance >= layout.ringSplitRadius - RING_HYSTERESIS_PX ? 1 : 0)
      : (distance >= layout.ringSplitRadius + RING_HYSTERESIS_PX ? 1 : 0);
  }

  const ringSectors = layout.sectors.filter(sector => sector.ring === targetRing);
  if (!ringSectors.length) return undefined;

  let candidate: WheelLayoutSector | undefined;
  if (layout.shape === "full") {
    const first = ringSectors[0];
    const offset = wrapAngle(rawAngle - first.start);
    candidate = ringSectors.find(sector => first.start + offset < sector.end) ?? first;
  } else {
    const arcSpan = layout.arcEnd - layout.arcStart;
    const rel = wrapAngle(rawAngle - layout.arcStart);
    if (rel <= arcSpan) {
      candidate = ringSectors.find(sector => layout.arcStart + rel < sector.end) ?? ringSectors[ringSectors.length - 1];
    } else if (rel <= arcSpan + EDGE_ANGLE_CUSHION_DEG) {
      candidate = ringSectors[ringSectors.length - 1];
    } else if (rel >= 360 - EDGE_ANGLE_CUSHION_DEG) {
      candidate = ringSectors[0];
    } else {
      return undefined;
    }
  }

  if (prevSelectedIndex === null || !candidate || candidate.index === prevSelectedIndex) return candidate;
  const prev = ringSectors.find(sector => sector.index === prevSelectedIndex);
  if (!prev) return candidate;

  const relPrev = wrapAngle(rawAngle - prev.start);
  const distPastEnd = relPrev >= prev.angle ? relPrev - prev.angle : 360;
  const distBeforeStart = relPrev > prev.angle ? 360 - relPrev : 360;
  return Math.min(distPastEnd, distBeforeStart) < WHEEL_SECTOR_HYSTERESIS_DEG ? prev : candidate;
}

/** Deterministic preview layout builder shared by Settings multi-pose previews. */
export function buildPreviewWheelLayout(
  slots: readonly WheelSlot[],
  pose: WheelPreviewPose,
  wheelSize = DEFAULT_WHEEL_SIZE,
): WheelAdaptiveLayout {
  const sectors = wheelSectors(slots);
  const safe: WheelSafeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
  const stage = { width: 420, height: 420 };
  const points: Record<WheelPreviewPose, { x: number; y: number }> = {
    full: { x: 210, y: 210 },
    left: { x: 14, y: 210 },
    right: { x: 406, y: 210 },
    top: { x: 210, y: 14 },
    bottom: { x: 210, y: 406 },
    "top-left": { x: 14, y: 14 },
    "top-right": { x: 406, y: 14 },
    "bottom-right": { x: 406, y: 406 },
    "bottom-left": { x: 14, y: 406 },
  };
  const pt = points[pose];
  return computeAdaptiveWheelLayout(
    { x: pt.x, y: pt.y, width: stage.width, height: stage.height },
    sectors,
    safe,
    { wheelSize, edgeMode: "adaptive" },
  );
}
