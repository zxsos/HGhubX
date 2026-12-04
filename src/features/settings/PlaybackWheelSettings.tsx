import { useEffect, useId, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { N_, tr } from "../../shared/i18n";
import { getHapticLevel, triggerHaptic } from "../../shared/lib/haptics";
import {
  DEFAULT_WHEEL_SLOTS, WHEEL_ACTIONS, resetWheelWidths, resizeWheelBoundary,
  setWheelSlotAction, wheelBoundaryBounds, wheelSectors, wheelSlotAngle,
  type WheelSector, type WheelSlot,
} from "../../shared/model/playbackWheel";
import {
  buildPreviewWheelLayout,
  type WheelCornerId, type WheelEdgeSide,
} from "../../shared/model/playbackWheelLayout";
import {
  MAX_WHEEL_SIZE, MAX_WHEEL_TRANSPARENCY, MIN_WHEEL_SIZE, WHEEL_SIZE_STEP,
  type PlaybackWheelHaptics,
} from "../../shared/model/playbackWheelPreferences";
import { useStore } from "../../shared/model/store";
import { IBoltF, IChevR, IClose } from "../../shared/ui/icons";
import { Button, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { Sheet } from "../../shared/ui/ios/overlays";
import { Toggle } from "../../shared/ui/ui";
import PlaybackWheelDial, {
  PlaybackWheelGlyph, WHEEL_DIAL_VIEWBOX, WHEEL_MID_RADIUS, WHEEL_OUTER_RADIUS, wheelActionLabel, wheelDialPoint,
} from "../playback/PlaybackWheelDial";
import PlaybackWheelSandbox from "./PlaybackWheelSandbox";
import { SourceSelect } from "./SourceSelect";
import "../../styles/playback-wheel-settings.css";

const WHEEL_HAPTICS = [
  ["app", N_("跟随")], ["off", N_("关")], ["light", N_("轻")], ["medium", N_("中")], ["strong", N_("强")],
] as const satisfies readonly (readonly [PlaybackWheelHaptics, string])[];

type PreviewTab = "full" | "edge" | "corner" | "sandbox";

const PREVIEW_TABS = [
  ["full", N_("整圆")],
  ["edge", N_("贴边")],
  ["corner", N_("贴角")],
  ["sandbox", N_("试划")],
] as const satisfies readonly (readonly [PreviewTab, string])[];

const EDGE_SIDES = [
  ["left", N_("贴左")],
  ["right", N_("贴右")],
  ["top", N_("贴顶")],
  ["bottom", N_("贴底")],
] as const satisfies readonly (readonly [WheelEdgeSide, string])[];

const CORNER_IDS = [
  ["bottom-left", N_("左下")],
  ["bottom-right", N_("右下")],
  ["top-left", N_("左上")],
  ["top-right", N_("右上")],
] as const satisfies readonly (readonly [WheelCornerId, string])[];

const POINTER_CENTER_DEADZONE_PX = 8;

function pointerAngle(event: { clientX: number; clientY: number }, box: DOMRect): number | null {
  const dx = event.clientX - box.left - box.width / 2;
  const dy = box.top + box.height / 2 - event.clientY;
  if (Math.hypot(dx, dy) < POINTER_CENTER_DEADZONE_PX) return null;
  return Math.atan2(dx, dy) * 180 / Math.PI;
}

function WheelPreview({
  slots, sectors, index, transparency, wheelSize, previewTab, edgeSide, cornerId, canResize,
  onSelect, onPreviewResize, onCommitResize,
}: {
  slots: WheelSlot[];
  sectors: WheelSector[];
  index: number;
  transparency: number;
  wheelSize: number;
  previewTab: Exclude<PreviewTab, "sandbox">;
  edgeSide: WheelEdgeSide;
  cornerId: WheelCornerId;
  canResize: boolean;
  onSelect: (index: number) => void;
  onPreviewResize: (next: WheelSlot[]) => void;
  onCommitResize: (next: WheelSlot[] | null) => void;
}) {
  const dial = useRef<HTMLDivElement>(null);
  const onPreviewResizeRef = useRef(onPreviewResize);
  onPreviewResizeRef.current = onPreviewResize;
  const onCommitResizeRef = useRef(onCommitResize);
  onCommitResizeRef.current = onCommitResize;
  const drag = useRef<{
    base: WheelSlot[];
    index: number;
    pointer: number;
    box: DOMRect;
    lastAngle: number;
    delta: number;
    minDelta: number;
    maxDelta: number;
    latest: WheelSlot[];
    target: HTMLButtonElement;
    captured: boolean;
    cleanup?: () => void;
  } | null>(null);

  const releaseDragState = () => {
    const state = drag.current;
    if (!state) return null;
    drag.current = null;
    state.cleanup?.();
    if (state.captured) {
      try {
        if (state.target.hasPointerCapture?.(state.pointer)) {
          state.target.releasePointerCapture(state.pointer);
        }
      } catch { /* ignore */ }
    }
    return state;
  };

  useEffect(() => {
    releaseDragState();
  }, [canResize, index, previewTab]);

  useEffect(() => () => {
    releaseDragState();
  }, []);

  if (previewTab !== "full") {
    const pose = previewTab === "edge" ? edgeSide : cornerId;
    const fanLayout = buildPreviewWheelLayout(slots, pose, wheelSize);
    const maxStageDim = 212;
    const scale = Math.min(1, maxStageDim / Math.max(fanLayout.box.width, fanLayout.box.height, 1));
    const displayW = Math.round(fanLayout.box.width * scale);
    const displayH = Math.round(fanLayout.box.height * scale);
    return <div className="ios-wheel-settings-preview is-fan" data-pose={pose}>
      {sectors.length === 0 ? (
        <div className="ios-wheel-settings-empty-fan">{tr("当前轮盘已全部留空")}</div>
      ) : (
        <div
          key={pose}
          className="ios-wheel-settings-fan-frame"
          role="group"
          aria-label={tr("轮盘动作")}
          style={{ width: `${displayW}px`, height: `${displayH}px` }}
        >
          <PlaybackWheelDial
            sectors={sectors}
            layout={fanLayout}
            selectedIndex={index}
            transparency={transparency}
            onSelect={onSelect}
            decorations={
              <>
                {fanLayout.sectors.map(sector => {
                  const midR = sector.innerRadius + (sector.outerRadius - sector.innerRadius) * (fanLayout.dualRing && sector.ring === 1 ? 0.6 : 0.5);
                  const rad = (sector.start + sector.angle / 2) * Math.PI / 180;
                  const x = fanLayout.originInBox.x + midR * Math.sin(rad);
                  const y = fanLayout.originInBox.y - midR * Math.cos(rad);
                  return <Button
                    key={`fan-sector-${sector.ring}-${sector.index}`}
                    type="button"
                    className="ios-wheel-settings-sector"
                    aria-label={`${tr("分区 {0}", String(sector.index + 1))} · ${wheelActionLabel(sector.action)}`}
                    aria-pressed={index === sector.index}
                    style={{ left: `${100 * x / fanLayout.box.width}%`, top: `${100 * y / fanLayout.box.height}%` }}
                    onClick={() => onSelect(sector.index)}
                  />;
                })}
              </>
            }
          />
        </div>
      )}
      {fanLayout.dualRing && sectors.length > 0 && (
        <div className="ios-wheel-settings-fan-caption">
          {tr("内弧放单次动作，外弧放音量／进度／倍速")}
        </div>
      )}
    </div>;
  }

  const selected = sectors.find(sector => sector.index === index);
  const boundaryAngle = selected && canResize ? selected.end : null;
  const handle = boundaryAngle !== null ? wheelDialPoint(boundaryAngle, WHEEL_MID_RADIUS) : null;
  const emptyRadius = sectors.length === 0 ? WHEEL_MID_RADIUS : WHEEL_OUTER_RADIUS - 3;
  const dialVisualSize = Math.round(176 + ((wheelSize - MIN_WHEEL_SIZE) / (MAX_WHEEL_SIZE - MIN_WHEEL_SIZE)) * 56);
  const applyDragMove = (pointerId: number, clientX: number, clientY: number) => {
    const state = drag.current;
    if (!state || state.pointer !== pointerId) return;
    const angle = pointerAngle({ clientX, clientY }, state.box);
    if (angle === null) return;
    const step = (angle - state.lastAngle + 540) % 360 - 180;
    state.delta = Math.max(state.minDelta, Math.min(state.maxDelta, state.delta + step));
    state.lastAngle = angle;
    const next = state.delta === 0 ? state.base : resizeWheelBoundary(state.base, state.index, state.delta);
    state.latest = next;
    onPreviewResizeRef.current(next);
  };
  const endDrag = (pointerId: number, commit: boolean) => {
    const state = drag.current;
    if (!state || state.pointer !== pointerId) return;
    releaseDragState();
    onCommitResizeRef.current(commit ? state.latest : null);
  };
  const updateDrag = (event: PointerEvent<HTMLButtonElement>) => {
    if (!drag.current?.captured) return;
    applyDragMove(event.pointerId, event.clientX, event.clientY);
  };

  return <div className="ios-wheel-settings-preview">
    <div
      className="ios-wheel-settings-dial"
      ref={dial}
      role="group"
      aria-label={tr("轮盘动作")}
      style={{ "--wheel-size": `${dialVisualSize}px` } as CSSProperties}
    >
      <PlaybackWheelDial sectors={sectors} selectedIndex={index} transparency={transparency} onSelect={onSelect}
        activeBoundaryAngle={boundaryAngle}
        center={!selected ? (
          <>
            <strong>{tr("分区 {0}", String(index + 1))}</strong>
            <span>{tr("留空")}</span>
          </>
        ) : undefined}
        decorations={
          <>
            {sectors.map(sector => {
              const point = wheelDialPoint(sector.start + sector.angle / 2, WHEEL_MID_RADIUS);
              return <Button key={`sector-${sector.index}`} type="button" className="ios-wheel-settings-sector"
                aria-label={`${tr("分区 {0}", String(sector.index + 1))} · ${wheelActionLabel(sector.action)}`}
                aria-pressed={index === sector.index}
                style={{ left: `${100 * point.x / WHEEL_DIAL_VIEWBOX}%`, top: `${100 * point.y / WHEEL_DIAL_VIEWBOX}%` }}
                onClick={() => onSelect(sector.index)} />;
            })}
            {slots.map((slot, slotIndex) => {
              if (slot.action !== null) return null;
              const point = wheelDialPoint(wheelSlotAngle(slotIndex), emptyRadius);
              return <Button key={`empty-${slotIndex}`} type="button" className="ios-wheel-settings-empty"
                aria-label={`${tr("分区 {0}", String(slotIndex + 1))} · ${tr("留空")}`}
                aria-pressed={index === slotIndex}
                style={{ left: `${100 * point.x / WHEEL_DIAL_VIEWBOX}%`, top: `${100 * point.y / WHEEL_DIAL_VIEWBOX}%` }}
                onClick={() => onSelect(slotIndex)}>
                <span aria-hidden="true">+</span>
              </Button>;
            })}
            {handle && boundaryAngle !== null && <Button type="button" className="ios-wheel-settings-boundary" data-no-haptic tabIndex={-1} aria-hidden="true"
              style={{
                left: `${100 * handle.x / WHEEL_DIAL_VIEWBOX}%`,
                top: `${100 * handle.y / WHEEL_DIAL_VIEWBOX}%`,
                "--boundary-angle": `${boundaryAngle}deg`,
              } as CSSProperties}
              onPointerDown={event => {
                if (!dial.current || drag.current || !event.isPrimary || event.button !== 0 || !selected) return;
                const bounds = wheelBoundaryBounds(sectors, index);
                if (!bounds) return;
                event.preventDefault();
                const target = event.currentTarget;
                let captured = false;
                try {
                  target.setPointerCapture(event.pointerId);
                  captured = true;
                } catch {
                  captured = false;
                }
                const box = dial.current.getBoundingClientRect();
                const startAngle = pointerAngle(event, box) ?? boundaryAngle;
                let cleanup: (() => void) | undefined;
                if (!captured) {
                  const onWinMove = (moveEvent: globalThis.PointerEvent) => {
                    applyDragMove(moveEvent.pointerId, moveEvent.clientX, moveEvent.clientY);
                  };
                  const onWinUp = (upEvent: globalThis.PointerEvent) => {
                    applyDragMove(upEvent.pointerId, upEvent.clientX, upEvent.clientY);
                    endDrag(upEvent.pointerId, true);
                  };
                  const onWinCancel = (cancelEvent: globalThis.PointerEvent) => {
                    endDrag(cancelEvent.pointerId, false);
                  };
                  window.addEventListener("pointermove", onWinMove);
                  window.addEventListener("pointerup", onWinUp);
                  window.addEventListener("pointercancel", onWinCancel);
                  cleanup = () => {
                    window.removeEventListener("pointermove", onWinMove);
                    window.removeEventListener("pointerup", onWinUp);
                    window.removeEventListener("pointercancel", onWinCancel);
                  };
                }
                drag.current = {
                  base: slots,
                  index,
                  pointer: event.pointerId,
                  box,
                  lastAngle: startAngle,
                  delta: 0,
                  minDelta: bounds.min - selected.end,
                  maxDelta: bounds.max - selected.end,
                  latest: slots,
                  target,
                  captured,
                  cleanup,
                };
              }}
              onPointerMove={updateDrag}
              onPointerUp={event => { if (drag.current?.captured) { updateDrag(event); endDrag(event.pointerId, true); } }}
              onPointerCancel={event => { if (drag.current?.captured) endDrag(event.pointerId, false); }}
              onLostPointerCapture={event => { if (drag.current?.captured) endDrag(event.pointerId, false); }}>
              <span />
            </Button>}
          </>
        } />
    </div>
  </div>;
}

const actionGroups = [
  { options: [{ value: "", label: N_("留空") }] },
  ...[...new Set(WHEEL_ACTIONS.map(item => item.group))].map(group => ({
    label: group,
    options: WHEEL_ACTIONS.filter(item => item.group === group).map(item => ({ value: item.id, label: item.label })),
  })),
];

export default function PlaybackWheelSettings() {
  const {
    playbackWheel, setPlaybackWheel,
    playbackWheelLandscape, setPlaybackWheelLandscape,
    playbackWheelSplit, setPlaybackWheelSplit,
    playbackWheelTransparency, setPlaybackWheelTransparency,
    playbackWheelHaptics, setPlaybackWheelHaptics,
    playbackWheelSize, setPlaybackWheelSize,
  } = useStore();
  const [open, setOpen] = useState(false);
  const [orientation, setOrientation] = useState<"portrait" | "landscape">("portrait");
  const [previewTab, setPreviewTab] = useState<PreviewTab>("full");
  const [edgeSide, setEdgeSide] = useState<WheelEdgeSide>("left");
  const [cornerId, setCornerId] = useState<WheelCornerId>("bottom-left");
  const [index, setIndex] = useState(0);
  const [previewSlots, setPreviewSlots] = useState<WheelSlot[] | null>(null);
  const [previewTransparency, setPreviewTransparency] = useState<number | null>(null);
  const [previewWheelSize, setPreviewWheelSize] = useState<number | null>(null);
  const sizeDragging = useRef(false);
  const transparencyDragging = useRef(false);
  const wheelSizeDragging = useRef(false);

  const isLandscapeDraft = playbackWheelSplit && orientation === "landscape";
  const storedSlots = isLandscapeDraft ? playbackWheelLandscape : playbackWheel;
  const draft = previewSlots ?? storedSlots;
  const transparency = previewTransparency ?? playbackWheelTransparency;
  const wheelSize = previewWheelSize ?? playbackWheelSize;

  const commitSlots = (updater: WheelSlot[] | ((previous: WheelSlot[]) => WheelSlot[])) => {
    const next = typeof updater === "function" ? updater(storedSlots) : updater;
    if (isLandscapeDraft) setPlaybackWheelLandscape(next);
    else setPlaybackWheel(next);
  };

  useEffect(() => {
    setPreviewSlots(null);
  }, [orientation, playbackWheelSplit, open, previewTab]);

  const fieldId = useId();
  const rangeId = useId();
  const wheelSizeId = useId();
  const transparencyId = useId();
  const hapticsId = useId();
  const title = tr("播放轮盘");
  const sectors = wheelSectors(draft);
  const selected = sectors.find(sector => sector.index === index);
  const bounds = wheelBoundaryBounds(sectors, index);
  const minimum = bounds && selected ? bounds.min - selected.start : 0;
  const maximum = bounds && selected ? bounds.max - selected.start : 0;
  const canResize = maximum - minimum > 0.000001;
  const minAngle = Math.ceil(minimum - 0.000001);
  const maxAngle = Math.floor(maximum + 0.000001);
  const angle = selected ? Math.round(selected.angle) : 0;
  const chosenAngle = Math.max(minAngle, Math.min(maxAngle, angle));
  const close = () => {
    sizeDragging.current = false;
    wheelSizeDragging.current = false;
    transparencyDragging.current = false;
    setPreviewSlots(null);
    setPreviewTransparency(null);
    setPreviewWheelSize(null);
    setOpen(false);
  };

  const commitTransparency = (value: number | null) => {
    transparencyDragging.current = false;
    setPreviewTransparency(null);
    if (value !== null) setPlaybackWheelTransparency(value);
  };
  const commitWheelSize = (value: number | null) => {
    wheelSizeDragging.current = false;
    setPreviewWheelSize(null);
    if (value !== null) setPlaybackWheelSize(value);
  };
  const commitSizePreview = () => {
    sizeDragging.current = false;
    setPreviewSlots(current => {
      if (current) commitSlots(current);
      return null;
    });
  };

  const sliderCleanupRef = useRef({ commitUp: () => {}, cancel: () => {} });
  sliderCleanupRef.current = {
    commitUp: () => {
      if (sizeDragging.current) commitSizePreview();
      if (wheelSizeDragging.current) commitWheelSize(previewWheelSize);
      if (transparencyDragging.current) commitTransparency(previewTransparency);
    },
    cancel: () => {
      if (sizeDragging.current) {
        sizeDragging.current = false;
        setPreviewSlots(null);
      }
      if (wheelSizeDragging.current) commitWheelSize(null);
      if (transparencyDragging.current) commitTransparency(null);
    },
  };

  useEffect(() => {
    if (!open) {
      sizeDragging.current = false;
      wheelSizeDragging.current = false;
      transparencyDragging.current = false;
      return;
    }
    const onPointerUp = () => sliderCleanupRef.current.commitUp();
    const onPointerCancel = () => sliderCleanupRef.current.cancel();
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    return () => {
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
    };
  }, [open]);

  return <>
    <Button className="ios-settings-row text-left pressable" aria-haspopup="dialog" aria-expanded={open} onClick={() => {
      setPreviewSlots(null);
      setPreviewTransparency(null);
      setPreviewWheelSize(null);
      setPreviewTab("full");
      setIndex(0);
      setOrientation("portrait");
      setOpen(true);
    }}>
      <span className="ios-setting-icon" aria-hidden="true"><IBoltF size={16} /></span>
      <span className="flex-1 text-[14px] text-on">{tr("自定义播放轮盘")}</span>
      <IChevR size={17} className="text-mut" aria-hidden="true" />
    </Button>
    <Sheet open={open} onClose={close} label={title}>
      <div className="ios-wheel-settings">
        <header className="ios-wheel-settings-header">
          <h2>{title}</h2>
          <Button className="ios-icon-button" aria-label={tr("关闭")} onClick={close}><IClose size={18} /></Button>
        </header>

        {/* 默认横竖屏联动；拆开后才分别编辑两个方向 */}
        <div className="ios-wheel-settings-orientation">
          <div className="ios-wheel-settings-link">
            <span className="flex-1 text-[14px] text-on">{tr("横竖屏分开设置")}</span>
            <Toggle desktop on={playbackWheelSplit} label={tr("横竖屏分开设置")} onChange={value => {
              setPreviewSlots(null);
              setPlaybackWheelSplit(value);
              setIndex(0);
            }} />
          </div>
          {playbackWheelSplit && <SegmentedControl aria-label={tr("屏幕方向")} activeIndex={orientation === "portrait" ? 0 : 1}>
            <Button type="button" aria-pressed={orientation === "portrait"} onClick={() => { setOrientation("portrait"); setIndex(0); }}>
              {tr("竖屏配置")}
            </Button>
            <Button type="button" aria-pressed={orientation === "landscape"} onClick={() => { setOrientation("landscape"); setIndex(0); }}>
              {tr("横屏配置")}
            </Button>
          </SegmentedControl>}
        </div>

        <div className="ios-wheel-settings-editor">
          <div className="ios-wheel-settings-visual">
            <div className="ios-wheel-settings-modebar">
              <SegmentedControl aria-label={tr("预览形态")} activeIndex={PREVIEW_TABS.findIndex(([id]) => id === previewTab)}>
                {PREVIEW_TABS.map(([id, label]) => (
                  <Button key={id} type="button" aria-pressed={previewTab === id} onClick={() => setPreviewTab(id)}>
                    {tr(label)}
                  </Button>
                ))}
              </SegmentedControl>
              {previewTab === "edge" && (
                <div className="ios-wheel-settings-pose-chips" role="group" aria-label={tr("贴边位置")}>
                  {EDGE_SIDES.map(([side, label]) => (
                    <Button key={side} type="button" className="ios-wheel-settings-pose-chip" aria-pressed={edgeSide === side}
                      onClick={() => setEdgeSide(side)}>
                      {tr(label)}
                    </Button>
                  ))}
                </div>
              )}
              {previewTab === "corner" && (
                <div className="ios-wheel-settings-pose-chips" role="group" aria-label={tr("贴角位置")}>
                  {CORNER_IDS.map(([corner, label]) => (
                    <Button key={corner} type="button" className="ios-wheel-settings-pose-chip" aria-pressed={cornerId === corner}
                      onClick={() => setCornerId(corner)}>
                      {tr(label)}
                    </Button>
                  ))}
                </div>
              )}
            </div>

            {previewTab === "sandbox" ? (
              <PlaybackWheelSandbox
                slots={draft}
                wheelSize={wheelSize}
                transparency={transparency}
                haptics={playbackWheelHaptics}
              />
            ) : (
              <WheelPreview
                slots={draft}
                sectors={sectors}
                index={index}
                transparency={transparency}
                wheelSize={wheelSize}
                previewTab={previewTab}
                edgeSide={edgeSide}
                cornerId={cornerId}
                canResize={canResize}
                onSelect={setIndex}
                onPreviewResize={setPreviewSlots}
                onCommitResize={next => {
                  setPreviewSlots(null);
                  if (next) commitSlots(next);
                }}
              />
            )}

            <div className="ios-wheel-settings-slot-strip" role="group" aria-label={tr("快速切换分区")}>
              {draft.map((slot, slotIndex) => {
                const slotLabel = slot.action ? wheelActionLabel(slot.action) : tr("留空");
                return (
                  <Button
                    key={`slot-chip-${slotIndex}`}
                    type="button"
                    className="ios-wheel-settings-slot-chip"
                    data-empty={slot.action === null || undefined}
                    aria-pressed={index === slotIndex}
                    aria-label={`${tr("分区 {0}", String(slotIndex + 1))} · ${slotLabel}`}
                    onClick={() => setIndex(slotIndex)}
                  >
                    <span className="ios-wheel-settings-slot-icon" aria-hidden="true">
                      {slot.action ? <PlaybackWheelGlyph action={slot.action} size={14} /> : "+"}
                    </span>
                    <span className="ios-wheel-settings-slot-name" aria-hidden="true">{slotLabel}</span>
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="ios-wheel-settings-fields">
            <div className="ios-wheel-settings-field">
              <div id={fieldId} className="ios-settings-slider-heading">{tr("分区 {0}", String(index + 1))}</div>
              <SourceSelect value={draft[index]?.action ?? ""} labelledBy={fieldId} label={tr("轮盘动作")}
                groups={actionGroups.map(group => ({
                  label: "label" in group && group.label ? tr(group.label) : undefined,
                  options: group.options.map(item => ({ value: item.value, label: tr(item.label) })),
                }))}
                onChange={value => {
                  const action = WHEEL_ACTIONS.find(item => item.id === value)?.id ?? null;
                  setPreviewSlots(null);
                  commitSlots(previous => setWheelSlotAction(previous, index, action));
                }} />
            </div>

            {selected && sectors.length > 1 && <div className="ios-settings-slider">
              <div className="ios-settings-slider-heading">
                <label htmlFor={rangeId}>{tr("区域大小")}</label>
                <span aria-hidden="true">{angle}°</span>
              </div>
              <Input id={rangeId} type="range" min={minAngle} max={Math.max(minAngle, maxAngle)} step={1} value={chosenAngle}
                disabled={minAngle >= maxAngle} aria-valuetext={`${angle}°`} className="ios-settings-range"
                style={{ "--settings-range-fill": `${100 * (chosenAngle - minAngle) / Math.max(1, maxAngle - minAngle)}%` } as CSSProperties}
                onPointerDown={() => { sizeDragging.current = true; }}
                onPointerUp={commitSizePreview}
                onPointerCancel={() => { sizeDragging.current = false; setPreviewSlots(null); }}
                onBlur={() => { if (previewSlots) commitSizePreview(); }}
                onChange={event => {
                  const next = event.currentTarget.valueAsNumber;
                  if (!Number.isFinite(next)) return;
                  const base = previewSlots ?? storedSlots;
                  const current = wheelSectors(base).find(sector => sector.index === index);
                  if (!current) return;
                  const updated = resizeWheelBoundary(base, index, next - current.angle);
                  if (sizeDragging.current) setPreviewSlots(updated);
                  else commitSlots(updated);
                }} />
            </div>}

            <div className="ios-settings-slider ios-wheel-settings-section">
              <div className="ios-settings-slider-heading">
                <label htmlFor={wheelSizeId}>{tr("轮盘大小")}</label>
                <span aria-hidden="true">{wheelSize}px</span>
              </div>
              <Input id={wheelSizeId} type="range" min={MIN_WHEEL_SIZE} max={MAX_WHEEL_SIZE} step={WHEEL_SIZE_STEP} value={wheelSize}
                aria-valuetext={`${wheelSize}px`} className="ios-settings-range"
                style={{ "--settings-range-fill": `${100 * (wheelSize - MIN_WHEEL_SIZE) / (MAX_WHEEL_SIZE - MIN_WHEEL_SIZE)}%` } as CSSProperties}
                onPointerDown={() => { wheelSizeDragging.current = true; }}
                onPointerUp={() => commitWheelSize(previewWheelSize)}
                onPointerCancel={() => commitWheelSize(null)}
                onBlur={() => { if (previewWheelSize !== null) commitWheelSize(previewWheelSize); }}
                onChange={event => {
                  const next = event.currentTarget.valueAsNumber;
                  if (!Number.isFinite(next)) return;
                  if (wheelSizeDragging.current) setPreviewWheelSize(next);
                  else setPlaybackWheelSize(next);
                }} />
            </div>

            <div className="ios-settings-slider ios-wheel-settings-transparency">
              <div className="ios-settings-slider-heading">
                <label htmlFor={transparencyId}>{tr("轮盘透明度")}</label>
                <span aria-hidden="true">{transparency}%</span>
              </div>
              <Input id={transparencyId} type="range" min={0} max={MAX_WHEEL_TRANSPARENCY} step={1} value={transparency}
                aria-valuetext={`${transparency}%`} className="ios-settings-range"
                style={{ "--settings-range-fill": `${100 * transparency / MAX_WHEEL_TRANSPARENCY}%` } as CSSProperties}
                onPointerDown={() => { transparencyDragging.current = true; }}
                onPointerUp={() => commitTransparency(previewTransparency)}
                onPointerCancel={() => commitTransparency(null)}
                onBlur={() => { if (previewTransparency !== null) commitTransparency(previewTransparency); }}
                onChange={event => {
                  const next = event.currentTarget.valueAsNumber;
                  if (!Number.isFinite(next)) return;
                  if (transparencyDragging.current) setPreviewTransparency(next);
                  else setPlaybackWheelTransparency(next);
                }} />
            </div>

            <div className="ios-wheel-settings-field ios-wheel-settings-haptics">
              <div id={hapticsId} className="ios-settings-slider-heading">{tr("轮盘震感")}</div>
              <SegmentedControl aria-labelledby={hapticsId} activeIndex={WHEEL_HAPTICS.findIndex(([level]) => level === playbackWheelHaptics)}>
                {WHEEL_HAPTICS.map(([level, label]) => <Button key={level} type="button" data-no-haptic aria-pressed={level === playbackWheelHaptics}
                  aria-label={level === "app" ? tr("跟随应用") : undefined}
                  onClick={() => {
                    setPlaybackWheelHaptics(level);
                    triggerHaptic("medium", level === "app" ? getHapticLevel() : level);
                  }}>{tr(label)}</Button>)}
              </SegmentedControl>
            </div>
          </div>
        </div>

        <footer className="ios-wheel-settings-footer">
          <Button variant="secondary" disabled={sectors.length < 2} onClick={() => {
            setPreviewSlots(null);
            commitSlots(resetWheelWidths);
          }}>
            {tr("恢复等分")}
          </Button>
          <Button variant="secondary" onClick={() => {
            setPreviewSlots(null);
            commitSlots(DEFAULT_WHEEL_SLOTS.map(item => ({ ...item })));
          }}>
            {tr("恢复默认轮盘")}
          </Button>
        </footer>
      </div>
    </Sheet>
  </>;
}
