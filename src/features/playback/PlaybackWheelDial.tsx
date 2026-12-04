import { useId, type CSSProperties, type ReactNode } from "react";
import { tr } from "../../shared/i18n";
import { WHEEL_ACTIONS, type WheelAction, type WheelSector } from "../../shared/model/playbackWheel";
import type { WheelAdaptiveLayout, WheelLayoutSector } from "../../shared/model/playbackWheelLayout";
import {
  IBack, IBoltF, IChevR, IClock, IClose, IComment, IExpand, IEyeOff, IHeart, IList,
  ILockF, IRefresh, ISettings, IStar, IVertSwap, IVol, IVolMute,
} from "../../shared/ui/icons";
import "../../styles/playback-wheel.css";

const ACTION_ICONS = {
  volume: IVol,
  seek: IClock,
  rate: IBoltF,
  volumeUp: IVol,
  volumeDown: IVol,
  seekBack: IBack,
  seekForward: IChevR,
  rateDown: IBoltF,
  rateUp: IBoltF,
  episodePicker: IList,
  swipeEpisode: IVertSwap,
  mute: IVolMute,
  like: IHeart,
  favorite: IStar,
  comments: IComment,
  lockControls: ILockF,
  fullscreen: IExpand,
  clean: IEyeOff,
  settings: ISettings,
  replay: IRefresh,
} satisfies Record<WheelAction, typeof IVol>;

const STEP_MARKS: Partial<Record<WheelAction, string>> = {
  volumeUp: "+", volumeDown: "−", rateUp: "+", rateDown: "−",
};

const CONTINUOUS_ACTIONS: ReadonlySet<WheelAction> = new Set(["volume", "seek", "rate"]);
export const WHEEL_DIAL_VIEWBOX = 240;
const CENTER = WHEEL_DIAL_VIEWBOX / 2;
export const WHEEL_INNER_RADIUS = 44;
export const WHEEL_OUTER_RADIUS = 113;
export const WHEEL_MID_RADIUS = (WHEEL_INNER_RADIUS + WHEEL_OUTER_RADIUS) / 2;

export function wheelDialPoint(angle: number, radius: number) {
  const radians = angle * Math.PI / 180;
  return { x: CENTER + radius * Math.sin(radians), y: CENTER - radius * Math.cos(radians) };
}

function polarFrom(origin: { x: number; y: number }, angle: number, radius: number) {
  const radians = angle * Math.PI / 180;
  return { x: origin.x + radius * Math.sin(radians), y: origin.y - radius * Math.cos(radians) };
}

/** True rounded annular petal with uniform parallel gaps and squircle-soft corners on all 4 vertices. */
function roundedPetalPath(
  origin: { x: number; y: number },
  startDeg: number,
  endDeg: number,
  innerRadius: number,
  outerRadius: number,
  gapPx: number,
) {
  const span = endDeg - startDeg;
  if (span >= 359.5) {
    const oTop = polarFrom(origin, 0, outerRadius);
    const oBot = polarFrom(origin, 180, outerRadius);
    const iTop = polarFrom(origin, 0, innerRadius);
    const iBot = polarFrom(origin, 180, innerRadius);
    return [
      `M ${oTop.x} ${oTop.y}`,
      `A ${outerRadius} ${outerRadius} 0 1 1 ${oBot.x} ${oBot.y}`,
      `A ${outerRadius} ${outerRadius} 0 1 1 ${oTop.x} ${oTop.y}`,
      `M ${iTop.x} ${iTop.y}`,
      `A ${innerRadius} ${innerRadius} 0 1 0 ${iBot.x} ${iBot.y}`,
      `A ${innerRadius} ${innerRadius} 0 1 0 ${iTop.x} ${iTop.y}`,
      "Z",
    ].join(" ");
  }

  const rIn = Math.max(12, innerRadius);
  const rOut = Math.max(rIn + 8, outerRadius);
  const thick = rOut - rIn;
  const padIn = Math.min(span * 0.22, (gapPx / (2 * rIn)) * (180 / Math.PI));
  const padOut = Math.min(span * 0.22, (gapPx / (2 * rOut)) * (180 / Math.PI));
  const sIn = startDeg + padIn;
  const eIn = endDeg - padIn;
  const sOut = startDeg + padOut;
  const eOut = endDeg - padOut;

  const lenIn = Math.max(0, (eIn - sIn) * Math.PI / 180 * rIn);
  const lenOut = Math.max(0, (eOut - sOut) * Math.PI / 180 * rOut);
  const crOut = Math.max(2, Math.min(13, thick * 0.34, lenOut * 0.38));
  const crIn = Math.max(1.5, Math.min(9.5, thick * 0.3, lenIn * 0.38));
  const dOut = (crOut / rOut) * (180 / Math.PI);
  const dIn = (crIn / rIn) * (180 / Math.PI);

  const cOS = polarFrom(origin, sOut, rOut);
  const pOSRad = polarFrom(origin, sOut, rOut - crOut);
  const pOSArc = polarFrom(origin, sOut + dOut, rOut);

  const cOE = polarFrom(origin, eOut, rOut);
  const pOEArc = polarFrom(origin, eOut - dOut, rOut);
  const pOERad = polarFrom(origin, eOut, rOut - crOut);

  const cIE = polarFrom(origin, eIn, rIn);
  const pIERad = polarFrom(origin, eIn, rIn + crIn);
  const pIEArc = polarFrom(origin, eIn - dIn, rIn);

  const cIS = polarFrom(origin, sIn, rIn);
  const pISArc = polarFrom(origin, sIn + dIn, rIn);
  const pISRad = polarFrom(origin, sIn, rIn + crIn);

  const largeOut = Number((eOut - dOut) - (sOut + dOut) > 180);
  const largeIn = Number((eIn - dIn) - (sIn + dIn) > 180);

  return [
    `M ${pOSRad.x.toFixed(2)} ${pOSRad.y.toFixed(2)}`,
    `Q ${cOS.x.toFixed(2)} ${cOS.y.toFixed(2)} ${pOSArc.x.toFixed(2)} ${pOSArc.y.toFixed(2)}`,
    `A ${rOut} ${rOut} 0 ${largeOut} 1 ${pOEArc.x.toFixed(2)} ${pOEArc.y.toFixed(2)}`,
    `Q ${cOE.x.toFixed(2)} ${cOE.y.toFixed(2)} ${pOERad.x.toFixed(2)} ${pOERad.y.toFixed(2)}`,
    `L ${pIERad.x.toFixed(2)} ${pIERad.y.toFixed(2)}`,
    `Q ${cIE.x.toFixed(2)} ${cIE.y.toFixed(2)} ${pIEArc.x.toFixed(2)} ${pIEArc.y.toFixed(2)}`,
    `A ${rIn} ${rIn} 0 ${largeIn} 0 ${pISArc.x.toFixed(2)} ${pISArc.y.toFixed(2)}`,
    `Q ${cIS.x.toFixed(2)} ${cIS.y.toFixed(2)} ${pISRad.x.toFixed(2)} ${pISRad.y.toFixed(2)}`,
    "Z",
  ].join(" ");
}

/** Plush rounded outer shell for semicircle / corner fan with soft corners on every vertex. */
function roundedWedgeShellPath(
  origin: { x: number; y: number },
  startDeg: number,
  endDeg: number,
  radius: number,
  outerCorner = 18,
  vertexCorner = 14,
) {
  const span = endDeg - startDeg;
  const cr = Math.min(outerCorner, radius * 0.24);
  const dArc = (cr / radius) * (180 / Math.PI);
  const vr = span < 175 ? Math.min(vertexCorner, radius * 0.22) : 0;

  const cStart = polarFrom(origin, startDeg, radius);
  const pStartRad = polarFrom(origin, startDeg, radius - cr);
  const pStartArc = polarFrom(origin, startDeg + dArc, radius);
  const cEnd = polarFrom(origin, endDeg, radius);
  const pEndArc = polarFrom(origin, endDeg - dArc, radius);
  const pEndRad = polarFrom(origin, endDeg, radius - cr);
  const largeArc = Number((endDeg - dArc) - (startDeg + dArc) > 180);

  if (vr > 0.5) {
    const pVertStart = polarFrom(origin, startDeg, vr);
    const pVertEnd = polarFrom(origin, endDeg, vr);
    return [
      `M ${pVertStart.x.toFixed(2)} ${pVertStart.y.toFixed(2)}`,
      `L ${pStartRad.x.toFixed(2)} ${pStartRad.y.toFixed(2)}`,
      `Q ${cStart.x.toFixed(2)} ${cStart.y.toFixed(2)} ${pStartArc.x.toFixed(2)} ${pStartArc.y.toFixed(2)}`,
      `A ${radius} ${radius} 0 ${largeArc} 1 ${pEndArc.x.toFixed(2)} ${pEndArc.y.toFixed(2)}`,
      `Q ${cEnd.x.toFixed(2)} ${cEnd.y.toFixed(2)} ${pEndRad.x.toFixed(2)} ${pEndRad.y.toFixed(2)}`,
      `L ${pVertEnd.x.toFixed(2)} ${pVertEnd.y.toFixed(2)}`,
      `Q ${origin.x.toFixed(2)} ${origin.y.toFixed(2)} ${pVertStart.x.toFixed(2)} ${pVertStart.y.toFixed(2)}`,
      "Z",
    ].join(" ");
  }

  return [
    `M ${pStartRad.x.toFixed(2)} ${pStartRad.y.toFixed(2)}`,
    `Q ${cStart.x.toFixed(2)} ${cStart.y.toFixed(2)} ${pStartArc.x.toFixed(2)} ${pStartArc.y.toFixed(2)}`,
    `A ${radius} ${radius} 0 ${largeArc} 1 ${pEndArc.x.toFixed(2)} ${pEndArc.y.toFixed(2)}`,
    `Q ${cEnd.x.toFixed(2)} ${cEnd.y.toFixed(2)} ${pEndRad.x.toFixed(2)} ${pEndRad.y.toFixed(2)}`,
    "Z",
  ].join(" ");
}

function arcLinePath(origin: { x: number; y: number }, startDeg: number, endDeg: number, radius: number, insetDeg: number) {
  const span = endDeg - startDeg;
  const inset = span >= 359.9 ? 0.03 : Math.min(insetDeg, span / 4.2);
  const start = startDeg + inset;
  const end = endDeg - inset;
  if (end <= start) return "";
  const from = polarFrom(origin, start, radius);
  const to = polarFrom(origin, end, radius);
  const largeArc = Number(end - start > 180);
  return `M ${from.x.toFixed(2)} ${from.y.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${to.x.toFixed(2)} ${to.y.toFixed(2)}`;
}

function petalOuterArcInsetDeg(span: number, innerRadius: number, outerRadius: number, gapPx: number) {
  const rOut = Math.max(innerRadius + 8, outerRadius);
  const thick = rOut - Math.max(12, innerRadius);
  const padOut = Math.min(span * 0.22, (gapPx / (2 * rOut)) * (180 / Math.PI));
  const lenOut = Math.max(0, (span - 2 * padOut) * Math.PI / 180 * rOut);
  const crOut = Math.max(2, Math.min(13, thick * 0.34, lenOut * 0.38));
  const dOut = (crOut / rOut) * (180 / Math.PI);
  return Math.min(span * 0.34, padOut + dOut + 4.5);
}

function sectorPath(sector: WheelSector) {
  return roundedPetalPath({ x: CENTER, y: CENTER }, sector.start, sector.start + sector.angle, WHEEL_INNER_RADIUS, WHEEL_OUTER_RADIUS, 4.2);
}

function rimArcPath(sector: WheelSector, radius: number) {
  const inset = petalOuterArcInsetDeg(sector.angle, WHEEL_INNER_RADIUS, WHEEL_OUTER_RADIUS, 4.2);
  return arcLinePath({ x: CENTER, y: CENTER }, sector.start, sector.start + sector.angle, radius, inset);
}

/** Draw a centered sub-arc growing symmetrically from the sector midpoint as progress goes 0 → 1. */
function progressArcPath(
  origin: { x: number; y: number },
  startDeg: number,
  endDeg: number,
  radius: number,
  insetDeg: number,
  progress: number,
) {
  const span = endDeg - startDeg;
  const inset = span >= 359.9 ? 0.03 : Math.min(insetDeg, span / 4.2);
  const fullStart = startDeg + inset;
  const fullEnd = endDeg - inset;
  if (fullEnd <= fullStart) return "";
  const clamped = Math.max(0.2, Math.min(1, progress));
  const mid = (fullStart + fullEnd) / 2;
  const half = ((fullEnd - fullStart) / 2) * clamped;
  const from = polarFrom(origin, mid - half, radius);
  const to = polarFrom(origin, mid + half, radius);
  const largeArc = Number(half * 2 > 180);
  return `M ${from.x.toFixed(2)} ${from.y.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${to.x.toFixed(2)} ${to.y.toFixed(2)}`;
}

function liftStyle(midDeg: number, px: number): CSSProperties {
  const rad = midDeg * Math.PI / 180;
  return {
    "--sector-lift-x": `${(Math.sin(rad) * px).toFixed(2)}px`,
    "--sector-lift-y": `${(-Math.cos(rad) * px).toFixed(2)}px`,
  } as CSSProperties;
}

function dialOpacityVars(transparency: number) {
  const glass = Math.max(0, Math.min(1, 1 - transparency / 100));
  const scrim = Math.max(0, Math.min(1, (transparency - 55) / 45));
  return {
    "--wheel-glass-opacity": Number(glass.toFixed(3)),
    "--wheel-stroke-opacity": Number(Math.max(0.92 * glass, 0.52).toFixed(3)),
    "--wheel-sector-stroke-opacity": Number(Math.max(0.9 * glass, 0.46).toFixed(3)),
    "--wheel-zone-stroke-opacity": Number(Math.max(0.95 * glass, 0.66).toFixed(3)),
    "--wheel-arc-opacity": Number(Math.max(0.88 * glass, 0.82).toFixed(3)),
    "--wheel-track-opacity": Number(Math.max(0.28 * glass, 0.24).toFixed(3)),
    "--wheel-hub-opacity": Number(Math.max(0.96 * glass, 0.48 * scrim).toFixed(3)),
    "--wheel-hub-light-opacity": Number(Math.max(0.96 * glass, 0.68 * scrim).toFixed(3)),
    "--wheel-scrim-opacity": Number(scrim.toFixed(3)),
  };
}

export function wheelActionLabel(action: WheelAction) {
  return tr(WHEEL_ACTIONS.find(entry => entry.id === action)?.label ?? action);
}

export function PlaybackWheelGlyph({ action, size }: { action: WheelAction; size: number }) {
  const Icon = ACTION_ICONS[action];
  return (
    <span className="playback-wheel-glyph" aria-hidden="true">
      <Icon size={size} />
      {STEP_MARKS[action] && <span className="playback-wheel-step">{STEP_MARKS[action]}</span>}
    </span>
  );
}

type Props = {
  sectors: readonly WheelSector[];
  layout?: WheelAdaptiveLayout;
  selectedIndex: number | null;
  transparency?: number;
  pointerAngle?: number | null;
  pointerProgress?: number | null;
  pointerDistance?: number | null;
  activeBoundaryAngle?: number | null;
  onSelect?: (index: number) => void;
  center?: ReactNode;
  decorations?: ReactNode;
};

function FanDial({
  layout,
  selectedIndex,
  transparency,
  pointerAngle,
  pointerProgress,
  pointerDistance,
  onSelect,
  decorations,
}: {
  layout: WheelAdaptiveLayout;
  selectedIndex: number | null;
  transparency: number;
  pointerAngle: number | null;
  pointerProgress: number | null;
  pointerDistance: number | null;
  onSelect?: (index: number) => void;
  decorations?: ReactNode;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const shellGradId = `${uid}-shell`;
  const idleGradId = `${uid}-idle`;
  const rimGradId = `${uid}-rim`;
  const selectedGradId = `${uid}-sel`;
  const hubGradId = `${uid}-hub`;
  const { box, originInBox, outerRadius, innerRadius, arcStart, arcEnd, inwardAngle, dualRing, ringSplitRadius } = layout;
  const selected: WheelLayoutSector | undefined = layout.sectors.find(sector => sector.index === selectedIndex);
  const selectedRing = selected?.ring ?? null;
  const label = selected ? wheelActionLabel(selected.action) : tr("取消");
  const style = {
    ...dialOpacityVars(transparency),
    "--wheel-origin-x": `${100 * originInBox.x / box.width}%`,
    "--wheel-origin-y": `${100 * originInBox.y / box.height}%`,
  } as CSSProperties;
  const fanLiftPx = layout.shape === "corner" ? 2.2 : 3;
  const selectedSlotR = selected
    ? selected.innerRadius + (selected.outerRadius - selected.innerRadius) * (dualRing && selected.ring === 1 ? 0.6 : 0.5)
    : 0;
  const selectedPetalThick = selected ? Math.max(0, (selected.outerRadius - 3) - (selected.innerRadius + 2)) : 0;
  const selectedCompact = selected
    ? 2 * selectedSlotR * Math.sin(selected.angle * Math.PI / 360) < 42
    : false;
  const pointerOffset = selected
    ? Math.max(5.5, Math.min(dualRing && selected.ring === 1 ? 7.5 : 10.5, selectedPetalThick * 0.16))
    : 8;
  const pointerBaseR = selected ? selected.innerRadius + 2 + fanLiftPx + pointerOffset : innerRadius + 10;
  const pointerClearance = selectedCompact ? 18 : (dualRing && selected?.ring === 1 ? 29 : 24);
  const pointerMaxR = selected
    ? Math.max(pointerBaseR, selectedSlotR + fanLiftPx - pointerClearance)
    : pointerBaseR + 4;
  const activePointerR = Math.min(
    pointerMaxR,
    pointerBaseR + (pointerProgress ?? 0) * Math.min(4, Math.max(0, pointerMaxR - pointerBaseR)),
  );
  const pointer = pointerAngle !== null && selected && selectedPetalThick >= 34
    ? polarFrom(originInBox, pointerAngle, activePointerR)
    : null;
  const compactPearl = selectedPetalThick < 50;
  const nearLatch = Boolean(selected?.continuous && (pointerProgress ?? 0) >= 0.78);
  const hubRadius = Math.max(20, innerRadius - 3);
  const hubCenter = polarFrom(
    originInBox,
    inwardAngle,
    layout.shape === "corner" ? Math.min(hubRadius * 0.58, 19) : Math.min(hubRadius * 0.48, 17),
  );
  const showHubText = layout.shape === "edge" && hubRadius >= 30;
  const selectedMidR = selected ? (selected.innerRadius + selected.outerRadius) / 2 : 0;
  const selectedChord = selected ? 2 * selectedMidR * Math.sin(selected.angle * Math.PI / 360) : 0;
  const showCornerBadge = Boolean(selected && layout.shape === "corner" && selectedChord < 42);
  const badgePoint = polarFrom(originInBox, inwardAngle, Math.min(outerRadius * 0.52, innerRadius + 24));
  const shellPath = roundedWedgeShellPath(originInBox, arcStart, arcEnd, outerRadius + 2, 18, 14);
  const hubPath = roundedWedgeShellPath(originInBox, arcStart, arcEnd, hubRadius, 12, 10);
  const rimInset = Math.ceil((18 / (outerRadius + 2)) * (180 / Math.PI)) + 2;
  const rimOuterPath = arcLinePath(originInBox, arcStart, arcEnd, outerRadius + 1, rimInset);

  return (
    <div
      className="playback-wheel-dial-surface playback-wheel-fan-surface"
      data-shape={layout.shape}
      data-dual-ring={dualRing || undefined}
      data-high-transparency={transparency >= 90 || undefined}
      style={style}
    >
      <span className="playback-wheel-origin-pulse" aria-hidden="true" />
      <svg className="playback-wheel-sectors" viewBox={`0 0 ${box.width} ${box.height}`} aria-hidden="true">
        <defs>
          <radialGradient id={shellGradId} cx="28%" cy="18%" r="86%">
            <stop offset="0%" stopColor="var(--wheel-shell-hi)" />
            <stop offset="52%" stopColor="var(--wheel-shell-mid)" />
            <stop offset="100%" stopColor="var(--wheel-shell-lo)" />
          </radialGradient>
          <linearGradient id={idleGradId} x1="16%" y1="4%" x2="84%" y2="96%">
            <stop offset="0%" stopColor="var(--wheel-idle-hi)" />
            <stop offset="100%" stopColor="var(--wheel-idle-lo)" />
          </linearGradient>
          <linearGradient id={rimGradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="var(--wheel-rim-hi)" />
            <stop offset="50%" stopColor="var(--wheel-rim-mid)" />
            <stop offset="100%" stopColor="var(--wheel-rim-lo)" />
          </linearGradient>
          <linearGradient id={selectedGradId} x1="15%" y1="0%" x2="85%" y2="100%">
            <stop offset="0%" stopColor="var(--wheel-sel-hi)" />
            <stop offset="100%" stopColor="var(--wheel-sel-lo)" />
          </linearGradient>
          <radialGradient id={hubGradId} cx="35%" cy="25%" r="78%">
            <stop offset="0%" stopColor="var(--wheel-hub-hi)" />
            <stop offset="100%" stopColor="var(--wheel-hub-lo)" />
          </radialGradient>
        </defs>
        <path
          className="playback-wheel-fan-backdrop"
          d={shellPath}
          style={{ fill: `url(#${shellGradId})` }}
        />
        {rimOuterPath && (
          <path className="playback-wheel-specular-rim" d={rimOuterPath} stroke={`url(#${rimGradId})`} />
        )}
        {layout.sectors.map(sector => {
          const isSelected = sector.index === selectedIndex;
          const midDeg = sector.start + sector.angle / 2;
          const dimmed = dualRing && selectedRing !== null && sector.ring !== selectedRing;
          return (
            <path
              key={`${sector.ring}-${sector.index}`}
              className="playback-wheel-sector"
              data-ring={sector.ring}
              data-dimmed={dimmed || undefined}
              data-adjustment={sector.continuous}
              data-selected={isSelected}
              data-editable={onSelect ? true : undefined}
              style={{
                ...liftStyle(midDeg, isSelected ? fanLiftPx : 0),
                fill: isSelected ? `url(#${selectedGradId})` : (!sector.continuous ? `url(#${idleGradId})` : undefined),
              }}
              onClick={onSelect ? () => onSelect(sector.index) : undefined}
              d={roundedPetalPath(originInBox, sector.start, sector.end, sector.innerRadius + 2, sector.outerRadius - 3, 4)}
            />
          );
        })}
        {dualRing && ringSplitRadius !== null && (
          <path
            className="playback-wheel-ring-divider"
            d={arcLinePath(originInBox, arcStart, arcEnd, ringSplitRadius, 4)}
          />
        )}
        {layout.sectors.map(sector => {
          if (!sector.continuous) return null;
          const isSelected = sector.index === selectedIndex;
          const midDeg = sector.start + sector.angle / 2;
          const inset = petalOuterArcInsetDeg(sector.angle, sector.innerRadius + 2, sector.outerRadius - 3, 4);
          const baseArc = arcLinePath(originInBox, sector.start, sector.end, sector.outerRadius - 7, inset);
          if (!baseArc) return null;
          const progArc = isSelected && pointerProgress !== null
            ? progressArcPath(originInBox, sector.start, sector.end, sector.outerRadius - 7, inset, pointerProgress)
            : "";
          return (
            <g
              key={`arc-${sector.ring}-${sector.index}`}
              className="playback-wheel-zone-group"
              data-selected={isSelected}
              style={liftStyle(midDeg, isSelected ? fanLiftPx : 0)}
            >
              <path className="playback-wheel-zone-track" data-selected={isSelected} d={baseArc} />
              <path
                className="playback-wheel-zone-arc"
                data-selected={isSelected}
                data-near-latch={isSelected && nearLatch ? true : undefined}
                d={progArc || baseArc}
              />
            </g>
          );
        })}
        <path
          className="playback-wheel-fan-hub"
          data-active={Boolean(selected)}
          style={{ fill: `url(#${hubGradId})` }}
          d={hubPath}
        />
        {pointer && (
          <g className="playback-wheel-pointer-group" data-near-latch={nearLatch || undefined}>
            <circle
              className="playback-wheel-pointer-halo"
              cx={pointer.x}
              cy={pointer.y}
              r={nearLatch ? (compactPearl ? 5.2 : 6.4) : (compactPearl ? 4.2 : 5)}
            />
            <circle
              className="playback-wheel-pointer"
              cx={pointer.x}
              cy={pointer.y}
              r={compactPearl ? 2.6 : 3.2}
            />
          </g>
        )}
      </svg>
      {layout.sectors.map(sector => {
        const isSelected = sector.index === selectedIndex;
        const midDeg = sector.start + sector.angle / 2;
        const midR = sector.innerRadius + (sector.outerRadius - sector.innerRadius) * (dualRing && sector.ring === 1 ? 0.6 : 0.5);
        const point = polarFrom(originInBox, midDeg, midR);
        const chordPx = 2 * midR * Math.sin(sector.angle * Math.PI / 360);
        const compact = chordPx < 42;
        const dimmed = dualRing && selectedRing !== null && sector.ring !== selectedRing;
        return (
          <span
            key={`${sector.ring}-${sector.index}`}
            className="playback-wheel-slot"
            data-ring={sector.ring}
            data-dimmed={dimmed || undefined}
            data-compact={compact || undefined}
            data-selected={isSelected}
            style={{
              left: `${100 * point.x / box.width}%`,
              top: `${100 * point.y / box.height}%`,
              ...liftStyle(midDeg, isSelected ? fanLiftPx : 0),
            }}
            aria-hidden="true"
          >
            <PlaybackWheelGlyph action={sector.action} size={compact ? 15 : 17} />
            {!compact && <span className="playback-wheel-slot-label">{wheelActionLabel(sector.action)}</span>}
          </span>
        );
      })}
      <span
        key={selected ? selected.action : "cancel"}
        className="playback-wheel-fan-hub-label"
        data-active={Boolean(selected)}
        style={{ left: `${100 * hubCenter.x / box.width}%`, top: `${100 * hubCenter.y / box.height}%` }}
        aria-hidden="true"
      >
        {selected ? <PlaybackWheelGlyph action={selected.action} size={15} /> : <IClose size={15} />}
        {showHubText && <span>{label}</span>}
      </span>
      {showCornerBadge && selected && (
        <span
          key={`badge-${selected.action}`}
          className="playback-wheel-fan-badge"
          style={{ left: `${100 * badgePoint.x / box.width}%`, top: `${100 * badgePoint.y / box.height}%` }}
          aria-hidden="true"
        >
          {wheelActionLabel(selected.action)}
        </span>
      )}
      {decorations}
    </div>
  );
}

/** Shared glass, sectors and action marks for the player and its editor. */
export default function PlaybackWheelDial({
  sectors,
  layout,
  selectedIndex,
  transparency = 0,
  pointerAngle = null,
  pointerProgress = null,
  pointerDistance = null,
  activeBoundaryAngle = null,
  onSelect,
  center,
  decorations,
}: Props) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  if (layout && layout.shape !== "full") {
    return (
      <FanDial
        layout={layout}
        selectedIndex={selectedIndex}
        transparency={transparency}
        pointerAngle={pointerAngle}
        pointerProgress={pointerProgress}
        pointerDistance={pointerDistance}
        onSelect={onSelect}
        decorations={decorations}
      />
    );
  }
  const rimGradId = `${uid}-full-rim`;
  const idleGradId = `${uid}-full-idle`;
  const selectedGradId = `${uid}-full-sel`;
  const selected = sectors.find(sector => sector.index === selectedIndex);
  const label = selected ? wheelActionLabel(selected.action) : tr("取消");
  const style = dialOpacityVars(transparency) as CSSProperties;
  const boundaryInner = activeBoundaryAngle !== null ? wheelDialPoint(activeBoundaryAngle, WHEEL_INNER_RADIUS) : null;
  const boundaryOuter = activeBoundaryAngle !== null ? wheelDialPoint(activeBoundaryAngle, WHEEL_OUTER_RADIUS) : null;
  const pointerRadius = WHEEL_INNER_RADIUS + 11.5 + (pointerProgress ?? 0) * 3.5;
  const pointer = pointerAngle !== null && selected ? wheelDialPoint(pointerAngle, pointerRadius) : null;
  const nearLatch = Boolean(selected && CONTINUOUS_ACTIONS.has(selected.action) && (pointerProgress ?? 0) >= 0.78);

  return (
    <div className="playback-wheel-dial-surface" data-shape="full" data-high-transparency={transparency >= 90 || undefined} style={style}>
      <span className="playback-wheel-origin-pulse" aria-hidden="true" />
      <svg className="playback-wheel-sectors" viewBox={`0 0 ${WHEEL_DIAL_VIEWBOX} ${WHEEL_DIAL_VIEWBOX}`} aria-hidden="true">
        <defs>
          <linearGradient id={rimGradId} x1="12%" y1="0%" x2="88%" y2="100%">
            <stop offset="0%" stopColor="var(--wheel-rim-hi)" />
            <stop offset="48%" stopColor="var(--wheel-rim-mid)" />
            <stop offset="100%" stopColor="var(--wheel-rim-lo)" />
          </linearGradient>
          <linearGradient id={idleGradId} x1="16%" y1="4%" x2="84%" y2="96%">
            <stop offset="0%" stopColor="var(--wheel-idle-hi)" />
            <stop offset="100%" stopColor="var(--wheel-idle-lo)" />
          </linearGradient>
          <linearGradient id={selectedGradId} x1="15%" y1="0%" x2="85%" y2="100%">
            <stop offset="0%" stopColor="var(--wheel-sel-hi)" />
            <stop offset="100%" stopColor="var(--wheel-sel-lo)" />
          </linearGradient>
        </defs>
        <circle
          className="playback-wheel-specular-rim"
          cx={CENTER}
          cy={CENTER}
          r={WHEEL_OUTER_RADIUS + 5.2}
          stroke={`url(#${rimGradId})`}
        />
        <circle
          className="playback-wheel-inner-bevel"
          cx={CENTER}
          cy={CENTER}
          r={WHEEL_INNER_RADIUS - 3}
        />
        {sectors.map(sector => {
          const isSelected = sector.index === selectedIndex;
          const midDeg = sector.start + sector.angle / 2;
          return (
            <path
              key={sector.index}
              className="playback-wheel-sector"
              data-adjustment={CONTINUOUS_ACTIONS.has(sector.action)}
              data-selected={isSelected}
              data-editable={onSelect ? true : undefined}
              style={{
                ...liftStyle(midDeg, isSelected ? 2.8 : 0),
                fill: isSelected ? `url(#${selectedGradId})` : (!CONTINUOUS_ACTIONS.has(sector.action) ? `url(#${idleGradId})` : undefined),
              }}
              onClick={onSelect ? () => onSelect(sector.index) : undefined}
              d={sectorPath(sector)}
            />
          );
        })}
        {sectors.map(sector => {
          if (!CONTINUOUS_ACTIONS.has(sector.action)) return null;
          const isSelected = sector.index === selectedIndex;
          const midDeg = sector.start + sector.angle / 2;
          const inset = petalOuterArcInsetDeg(sector.angle, WHEEL_INNER_RADIUS, WHEEL_OUTER_RADIUS, 4.2);
          const baseArc = rimArcPath(sector, WHEEL_OUTER_RADIUS - 5.5);
          if (!baseArc) return null;
          const progArc = isSelected && pointerProgress !== null
            ? progressArcPath({ x: CENTER, y: CENTER }, sector.start, sector.start + sector.angle, WHEEL_OUTER_RADIUS - 5.5, inset, pointerProgress)
            : "";
          return (
            <g
              key={`arc-${sector.index}`}
              className="playback-wheel-zone-group"
              data-selected={isSelected}
              style={liftStyle(midDeg, isSelected ? 2.8 : 0)}
            >
              <path className="playback-wheel-zone-track" data-selected={isSelected} d={baseArc} />
              <path
                className="playback-wheel-zone-arc"
                data-selected={isSelected}
                data-near-latch={isSelected && nearLatch ? true : undefined}
                d={progArc || baseArc}
              />
            </g>
          );
        })}
        {boundaryInner && boundaryOuter && (
          <line
            className="playback-wheel-boundary-line"
            x1={boundaryInner.x}
            y1={boundaryInner.y}
            x2={boundaryOuter.x}
            y2={boundaryOuter.y}
          />
        )}
        {pointer && (
          <g className="playback-wheel-pointer-group" data-near-latch={nearLatch || undefined}>
            <circle
              className="playback-wheel-pointer-halo"
              cx={pointer.x}
              cy={pointer.y}
              r={nearLatch ? 6.8 : 5.4}
            />
            <circle
              className="playback-wheel-pointer"
              cx={pointer.x}
              cy={pointer.y}
              r={3.3}
            />
          </g>
        )}
      </svg>
      {sectors.map(sector => {
        const isSelected = sector.index === selectedIndex;
        const midDeg = sector.start + sector.angle / 2;
        const point = wheelDialPoint(midDeg, WHEEL_MID_RADIUS);
        return (
          <span
            key={sector.index}
            className="playback-wheel-slot"
            data-selected={isSelected}
            style={{
              left: `${point.x / 2.4}%`,
              top: `${point.y / 2.4}%`,
              ...liftStyle(midDeg, isSelected ? 2.8 : 0),
            }}
            aria-hidden="true"
          >
            <PlaybackWheelGlyph action={sector.action} size={18} />
            {sector.angle >= 40 && <span className="playback-wheel-slot-label">{wheelActionLabel(sector.action)}</span>}
          </span>
        );
      })}
      <span className="playback-wheel-center" data-active={Boolean(selected)} aria-hidden="true">
        {center ?? (
          <span key={selected ? selected.action : "cancel"} className="playback-wheel-center-content">
            {selected ? <PlaybackWheelGlyph action={selected.action} size={17} /> : <IClose size={17} />}
            <span>{label}</span>
          </span>
        )}
      </span>
      {decorations}
    </div>
  );
}
