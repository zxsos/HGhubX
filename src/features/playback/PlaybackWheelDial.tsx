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
export const WHEEL_INNER_RADIUS = 41;
export const WHEEL_OUTER_RADIUS = 117;
export const WHEEL_MID_RADIUS = (WHEEL_INNER_RADIUS + WHEEL_OUTER_RADIUS) / 2;

export function wheelDialPoint(angle: number, radius: number) {
  const radians = angle * Math.PI / 180;
  return { x: CENTER + radius * Math.sin(radians), y: CENTER - radius * Math.cos(radians) };
}

function polarFrom(origin: { x: number; y: number }, angle: number, radius: number) {
  const radians = angle * Math.PI / 180;
  return { x: origin.x + radius * Math.sin(radians), y: origin.y - radius * Math.cos(radians) };
}

function annularArcPath(
  origin: { x: number; y: number },
  startDeg: number,
  endDeg: number,
  innerRadius: number,
  outerRadius: number,
  padDeg: number,
) {
  const span = endDeg - startDeg;
  const space = span >= 359.9 ? 0.03 : Math.min(padDeg, span / 8);
  const start = startDeg + space;
  const end = endDeg - space;
  const outerStart = polarFrom(origin, start, outerRadius);
  const outerEnd = polarFrom(origin, end, outerRadius);
  const innerStart = polarFrom(origin, start, innerRadius);
  const innerEnd = polarFrom(origin, end, innerRadius);
  const largeArc = Number(end - start > 180);

  return [
    `M ${outerStart.x} ${outerStart.y}`,
    `A ${outerRadius} ${outerRadius} 0 ${largeArc} 1 ${outerEnd.x} ${outerEnd.y}`,
    `L ${innerEnd.x} ${innerEnd.y}`,
    `A ${innerRadius} ${innerRadius} 0 ${largeArc} 0 ${innerStart.x} ${innerStart.y}`,
    "Z",
  ].join(" ");
}

function wedgePath(origin: { x: number; y: number }, startDeg: number, endDeg: number, radius: number) {
  const from = polarFrom(origin, startDeg, radius);
  const to = polarFrom(origin, endDeg, radius);
  const largeArc = Number(endDeg - startDeg > 180);
  return `M ${origin.x} ${origin.y} L ${from.x} ${from.y} A ${radius} ${radius} 0 ${largeArc} 1 ${to.x} ${to.y} Z`;
}

function arcLinePath(origin: { x: number; y: number }, startDeg: number, endDeg: number, radius: number, insetDeg: number) {
  const span = endDeg - startDeg;
  const inset = span >= 359.9 ? 0.03 : Math.min(insetDeg, span / 5);
  const start = startDeg + inset;
  const end = endDeg - inset;
  if (end <= start) return "";
  const from = polarFrom(origin, start, radius);
  const to = polarFrom(origin, end, radius);
  const largeArc = Number(end - start > 180);
  return `M ${from.x} ${from.y} A ${radius} ${radius} 0 ${largeArc} 1 ${to.x} ${to.y}`;
}

function sectorPath(sector: WheelSector) {
  return annularArcPath({ x: CENTER, y: CENTER }, sector.start, sector.start + sector.angle, WHEEL_INNER_RADIUS, WHEEL_OUTER_RADIUS, 1.2);
}

function rimArcPath(sector: WheelSector, radius: number) {
  return arcLinePath({ x: CENTER, y: CENTER }, sector.start, sector.start + sector.angle, radius, 4.5);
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
  const inset = span >= 359.9 ? 0.03 : Math.min(insetDeg, span / 5);
  const fullStart = startDeg + inset;
  const fullEnd = endDeg - inset;
  if (fullEnd <= fullStart) return "";
  const clamped = Math.max(0.18, Math.min(1, progress));
  const mid = (fullStart + fullEnd) / 2;
  const half = ((fullEnd - fullStart) / 2) * clamped;
  const from = polarFrom(origin, mid - half, radius);
  const to = polarFrom(origin, mid + half, radius);
  const largeArc = Number(half * 2 > 180);
  return `M ${from.x} ${from.y} A ${radius} ${radius} 0 ${largeArc} 1 ${to.x} ${to.y}`;
}

function liftStyle(midDeg: number, px: number): CSSProperties {
  const rad = midDeg * Math.PI / 180;
  return {
    "--sector-lift-x": `${(Math.sin(rad) * px).toFixed(2)}px`,
    "--sector-lift-y": `${(-Math.cos(rad) * px).toFixed(2)}px`,
  } as CSSProperties;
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
    "--wheel-glass-opacity": Math.max(0, 1 - transparency / 100),
    "--wheel-origin-x": `${100 * originInBox.x / box.width}%`,
    "--wheel-origin-y": `${100 * originInBox.y / box.height}%`,
  } as CSSProperties;
  const ring0Mid = layout.sectors.find(s => s.ring === 0);
  const ring1Mid = layout.sectors.find(s => s.ring === 1);
  const safeRing0MaxR = ring0Mid ? Math.max(innerRadius + 10, (ring0Mid.innerRadius + ring0Mid.outerRadius) / 2 - 20) : innerRadius + 16;
  const safeRing1BaseR = ringSplitRadius !== null ? ringSplitRadius + 5 : innerRadius + 6;
  const safeRing1MaxR = ring1Mid ? Math.max(safeRing1BaseR + 8, (ring1Mid.innerRadius + ring1Mid.outerRadius) / 2 - 22) : outerRadius - 24;
  const activePointerR = dualRing && selectedRing === 1
    ? safeRing1BaseR + (pointerProgress ?? 0) * (safeRing1MaxR - safeRing1BaseR)
    : Math.min(
        safeRing0MaxR,
        pointerDistance !== null && Number.isFinite(pointerDistance)
          ? Math.max(innerRadius + 4, Math.min(safeRing0MaxR, innerRadius + 4 + (pointerDistance - innerRadius) * 0.35))
          : innerRadius + 4 + (pointerProgress ?? 0) * (safeRing0MaxR - innerRadius - 4),
      );
  const fanLiftPx = layout.shape === "corner" ? 2 : 2.8;
  const pointerOrigin = pointerAngle !== null ? polarFrom(originInBox, pointerAngle, innerRadius) : null;
  const pointer = pointerAngle !== null ? polarFrom(originInBox, pointerAngle, activePointerR) : null;
  const nearLatch = Boolean(selected?.continuous && (pointerProgress ?? 0) >= 0.8);
  const hubRadius = Math.max(20, innerRadius - 2);
  const hubCenter = polarFrom(
    originInBox,
    inwardAngle,
    layout.shape === "corner" ? Math.min(hubRadius * 0.56, 20) : Math.min(hubRadius * 0.48, 18),
  );
  const showHubText = layout.shape === "edge" && hubRadius >= 30;
  const selectedMidR = selected ? (selected.innerRadius + selected.outerRadius) / 2 : 0;
  const selectedChord = selected ? 2 * selectedMidR * Math.sin(selected.angle * Math.PI / 360) : 0;
  const showCornerBadge = Boolean(selected && layout.shape === "corner" && selectedChord < 42);
  const badgePoint = polarFrom(originInBox, inwardAngle, Math.min(outerRadius * 0.52, innerRadius + 24));
  const rimOuterPath = arcLinePath(originInBox, arcStart, arcEnd, outerRadius - 0.75, 0.5);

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
          d={wedgePath(originInBox, arcStart, arcEnd, outerRadius)}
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
              d={annularArcPath(originInBox, sector.start, sector.end, sector.innerRadius, sector.outerRadius, 0.9)}
            />
          );
        })}
        {dualRing && ringSplitRadius !== null && (
          <path
            className="playback-wheel-ring-divider"
            d={arcLinePath(originInBox, arcStart, arcEnd, ringSplitRadius, 1.5)}
          />
        )}
        {layout.sectors.map(sector => {
          if (!sector.continuous) return null;
          const isSelected = sector.index === selectedIndex;
          const midDeg = sector.start + sector.angle / 2;
          const baseArc = arcLinePath(originInBox, sector.start, sector.end, sector.outerRadius - 3.5, 3);
          if (!baseArc) return null;
          const progArc = isSelected && pointerProgress !== null
            ? progressArcPath(originInBox, sector.start, sector.end, sector.outerRadius - 3.5, 3, pointerProgress)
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
          d={wedgePath(originInBox, arcStart, arcEnd, hubRadius)}
        />
        {pointerOrigin && pointer && (
          <g className="playback-wheel-pointer-group" data-near-latch={nearLatch || undefined}>
            <line
              className="playback-wheel-pointer-ray"
              x1={pointerOrigin.x}
              y1={pointerOrigin.y}
              x2={pointer.x}
              y2={pointer.y}
            />
            <circle
              className="playback-wheel-pointer-halo"
              cx={pointer.x}
              cy={pointer.y}
              r={nearLatch ? 7.5 : 5.5}
            />
            <circle
              className="playback-wheel-pointer"
              cx={pointer.x}
              cy={pointer.y}
              r={3.4}
            />
          </g>
        )}
      </svg>
      {layout.sectors.map(sector => {
        const isSelected = sector.index === selectedIndex;
        const midDeg = sector.start + sector.angle / 2;
        const midR = (sector.innerRadius + sector.outerRadius) / 2;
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
  const style = { "--wheel-glass-opacity": Math.max(0, 1 - transparency / 100) } as CSSProperties;
  const boundaryInner = activeBoundaryAngle !== null ? wheelDialPoint(activeBoundaryAngle, WHEEL_INNER_RADIUS) : null;
  const boundaryOuter = activeBoundaryAngle !== null ? wheelDialPoint(activeBoundaryAngle, WHEEL_OUTER_RADIUS) : null;
  const pointerRadius = WHEEL_INNER_RADIUS + 4 + (pointerProgress ?? 0) * 18;
  const pointerOrigin = pointerAngle !== null ? wheelDialPoint(pointerAngle, WHEEL_INNER_RADIUS) : null;
  const pointer = pointerAngle !== null ? wheelDialPoint(pointerAngle, pointerRadius) : null;
  const nearLatch = Boolean(selected && CONTINUOUS_ACTIONS.has(selected.action) && (pointerProgress ?? 0) >= 0.8);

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
          r={WHEEL_OUTER_RADIUS + 1.4}
          stroke={`url(#${rimGradId})`}
        />
        <circle
          className="playback-wheel-inner-bevel"
          cx={CENTER}
          cy={CENTER}
          r={WHEEL_INNER_RADIUS - 0.6}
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
          const baseArc = rimArcPath(sector, WHEEL_OUTER_RADIUS - 4);
          if (!baseArc) return null;
          const progArc = isSelected && pointerProgress !== null
            ? progressArcPath({ x: CENTER, y: CENTER }, sector.start, sector.start + sector.angle, WHEEL_OUTER_RADIUS - 4, 4.5, pointerProgress)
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
        {pointerOrigin && pointer && (
          <g className="playback-wheel-pointer-group" data-near-latch={nearLatch || undefined}>
            <line
              className="playback-wheel-pointer-ray"
              x1={pointerOrigin.x}
              y1={pointerOrigin.y}
              x2={pointer.x}
              y2={pointer.y}
            />
            <circle
              className="playback-wheel-pointer-halo"
              cx={pointer.x}
              cy={pointer.y}
              r={nearLatch ? 7.5 : 5.5}
            />
            <circle
              className="playback-wheel-pointer"
              cx={pointer.x}
              cy={pointer.y}
              r={3.5}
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
