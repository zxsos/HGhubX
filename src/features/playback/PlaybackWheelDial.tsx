import type { CSSProperties, ReactNode } from "react";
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
  const { box, originInBox, outerRadius, innerRadius, arcStart, arcEnd, inwardAngle, dualRing, ringSplitRadius } = layout;
  const selected: WheelLayoutSector | undefined = layout.sectors.find(sector => sector.index === selectedIndex);
  const label = selected ? wheelActionLabel(selected.action) : tr("取消");
  const style = { "--wheel-glass-opacity": Math.max(0, 1 - transparency / 100) } as CSSProperties;
  const maxPointerR = outerRadius - 6;
  const activePointerR = pointerDistance !== null && Number.isFinite(pointerDistance)
    ? Math.max(innerRadius + 3, Math.min(maxPointerR, pointerDistance))
    : innerRadius + 4 + (pointerProgress ?? 0) * Math.max(14, outerRadius - innerRadius - 12);
  const pointerOrigin = pointerAngle !== null ? polarFrom(originInBox, pointerAngle, innerRadius) : null;
  const pointer = pointerAngle !== null ? polarFrom(originInBox, pointerAngle, activePointerR) : null;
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

  return (
    <div
      className="playback-wheel-dial-surface playback-wheel-fan-surface"
      data-shape={layout.shape}
      data-dual-ring={dualRing || undefined}
      data-high-transparency={transparency >= 90 || undefined}
      style={style}
    >
      <svg className="playback-wheel-sectors" viewBox={`0 0 ${box.width} ${box.height}`} aria-hidden="true">
        <path className="playback-wheel-fan-backdrop" d={wedgePath(originInBox, arcStart, arcEnd, outerRadius)} />
        {layout.sectors.map(sector => (
          <path
            key={`${sector.ring}-${sector.index}`}
            className="playback-wheel-sector"
            data-ring={sector.ring}
            data-adjustment={sector.continuous}
            data-selected={sector.index === selectedIndex}
            data-editable={onSelect ? true : undefined}
            onClick={onSelect ? () => onSelect(sector.index) : undefined}
            d={annularArcPath(originInBox, sector.start, sector.end, sector.innerRadius, sector.outerRadius, 0.9)}
          />
        ))}
        {dualRing && ringSplitRadius !== null && (
          <path
            className="playback-wheel-ring-divider"
            d={arcLinePath(originInBox, arcStart, arcEnd, ringSplitRadius, 1.5)}
          />
        )}
        {layout.sectors.map(sector => {
          if (!sector.continuous) return null;
          const arc = arcLinePath(originInBox, sector.start, sector.end, sector.outerRadius - 3.5, 3);
          if (!arc) return null;
          return (
            <path
              key={`arc-${sector.ring}-${sector.index}`}
              className="playback-wheel-zone-arc"
              data-selected={sector.index === selectedIndex}
              d={arc}
            />
          );
        })}
        <path
          className="playback-wheel-fan-hub"
          data-active={Boolean(selected)}
          d={wedgePath(originInBox, arcStart, arcEnd, hubRadius)}
        />
        {pointerOrigin && pointer && (
          <>
            <line
              className="playback-wheel-pointer-ray"
              x1={pointerOrigin.x}
              y1={pointerOrigin.y}
              x2={pointer.x}
              y2={pointer.y}
            />
            <circle
              className="playback-wheel-pointer"
              cx={pointer.x}
              cy={pointer.y}
              r={3.5}
            />
          </>
        )}
      </svg>
      {layout.sectors.map(sector => {
        const midR = (sector.innerRadius + sector.outerRadius) / 2;
        const point = polarFrom(originInBox, sector.start + sector.angle / 2, midR);
        const chordPx = 2 * midR * Math.sin(sector.angle * Math.PI / 360);
        const compact = chordPx < 42;
        return (
          <span
            key={`${sector.ring}-${sector.index}`}
            className="playback-wheel-slot"
            data-ring={sector.ring}
            data-compact={compact || undefined}
            data-selected={sector.index === selectedIndex}
            style={{ left: `${100 * point.x / box.width}%`, top: `${100 * point.y / box.height}%` }}
            aria-hidden="true"
          >
            <PlaybackWheelGlyph action={sector.action} size={compact ? 15 : 17} />
            {!compact && <span className="playback-wheel-slot-label">{wheelActionLabel(sector.action)}</span>}
          </span>
        );
      })}
      <span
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
  const selected = sectors.find(sector => sector.index === selectedIndex);
  const label = selected ? wheelActionLabel(selected.action) : tr("取消");
  const style = { "--wheel-glass-opacity": Math.max(0, 1 - transparency / 100) } as CSSProperties;
  const boundaryInner = activeBoundaryAngle !== null ? wheelDialPoint(activeBoundaryAngle, WHEEL_INNER_RADIUS) : null;
  const boundaryOuter = activeBoundaryAngle !== null ? wheelDialPoint(activeBoundaryAngle, WHEEL_OUTER_RADIUS) : null;
  const pointerRadius = WHEEL_INNER_RADIUS + 4 + (pointerProgress ?? 0) * 14;
  const pointerOrigin = pointerAngle !== null ? wheelDialPoint(pointerAngle, WHEEL_INNER_RADIUS) : null;
  const pointer = pointerAngle !== null ? wheelDialPoint(pointerAngle, pointerRadius) : null;

  return (
    <div className="playback-wheel-dial-surface" data-shape="full" data-high-transparency={transparency >= 90 || undefined} style={style}>
      <svg className="playback-wheel-sectors" viewBox={`0 0 ${WHEEL_DIAL_VIEWBOX} ${WHEEL_DIAL_VIEWBOX}`} aria-hidden="true">
        {sectors.map(sector => (
          <path
            key={sector.index}
            className="playback-wheel-sector"
            data-adjustment={CONTINUOUS_ACTIONS.has(sector.action)}
            data-selected={sector.index === selectedIndex}
            data-editable={onSelect ? true : undefined}
            onClick={onSelect ? () => onSelect(sector.index) : undefined}
            d={sectorPath(sector)}
          />
        ))}
        {sectors.map(sector => {
          if (!CONTINUOUS_ACTIONS.has(sector.action)) return null;
          const arc = rimArcPath(sector, WHEEL_OUTER_RADIUS - 4);
          if (!arc) return null;
          return (
            <path
              key={`arc-${sector.index}`}
              className="playback-wheel-zone-arc"
              data-selected={sector.index === selectedIndex}
              d={arc}
            />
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
          <>
            <line
              className="playback-wheel-pointer-ray"
              x1={pointerOrigin.x}
              y1={pointerOrigin.y}
              x2={pointer.x}
              y2={pointer.y}
            />
            <circle
              className="playback-wheel-pointer"
              cx={pointer.x}
              cy={pointer.y}
              r={3.5}
            />
          </>
        )}
      </svg>
      {sectors.map(sector => {
        const point = wheelDialPoint(sector.start + sector.angle / 2, WHEEL_MID_RADIUS);
        return (
          <span
            key={sector.index}
            className="playback-wheel-slot"
            data-selected={sector.index === selectedIndex}
            style={{ left: `${point.x / 2.4}%`, top: `${point.y / 2.4}%` }}
            aria-hidden="true"
          >
            <PlaybackWheelGlyph action={sector.action} size={18} />
            {sector.angle >= 40 && <span className="playback-wheel-slot-label">{wheelActionLabel(sector.action)}</span>}
          </span>
        );
      })}
      <span className="playback-wheel-center" data-active={Boolean(selected)} aria-hidden="true">
        {center ?? (
          <>
            {selected ? <PlaybackWheelGlyph action={selected.action} size={17} /> : <IClose size={17} />}
            <span>{label}</span>
          </>
        )}
      </span>
      {decorations}
    </div>
  );
}
