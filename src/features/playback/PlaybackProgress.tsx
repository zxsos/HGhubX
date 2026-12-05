import { useSyncExternalStore, type HTMLAttributes } from "react";
import { fmtTime } from "../../shared/api/api";
import type { PlaybackClock } from "./playbackClock";

type PreviewStore = {
  getSnapshot: () => number | null;
  subscribe: (listener: () => void) => () => void;
};

const noopSubscribe = () => () => {};
const nullSnapshot = () => null;

/** Only these small subscribers repaint on timeupdate or scrub, not the entire Feed. */
export function PlaybackProgress({ clock, duration, preview = null, previewStore, position = false, ...props }: HTMLAttributes<HTMLDivElement> & {
  clock: PlaybackClock;
  duration: number;
  preview?: number | null;
  previewStore?: PreviewStore;
  position?: boolean;
}) {
  const time = useSyncExternalStore(clock.subscribe, clock.getSnapshot, clock.getSnapshot);
  const livePreview = useSyncExternalStore(
    previewStore ? previewStore.subscribe : noopSubscribe,
    previewStore ? previewStore.getSnapshot : nullSnapshot,
    nullSnapshot,
  );
  const activePreview = livePreview ?? preview;
  const value = Math.max(0, Math.min(1, activePreview ?? (duration > 0 ? time / duration : 0)));
  if (position) {
    // Translate a 100%-width track wrapper so % is relative to the track, not the knob width.
    return (
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          transform: `translate3d(${value * 100}%, 0, 0)`,
          transition: activePreview !== null ? "none" : "transform .25s linear",
        }}
      >
        <div {...props} style={{ ...props.style, left: 0 }} />
      </div>
    );
  }
  return (
    <div
      {...props}
      style={{
        ...props.style,
        width: "100%",
        transformOrigin: "left center",
        transform: `scaleX(${value})`,
      }}
    />
  );
}

export function PlaybackTime({ clock, duration, padMinutes = false, ...props }: HTMLAttributes<HTMLSpanElement> & {
  clock: PlaybackClock;
  /** When provided, renders "current / total" in one label. */
  duration?: number;
  padMinutes?: boolean;
}) {
  const time = useSyncExternalStore(clock.subscribe, clock.getSnapshot, clock.getSnapshot);
  const format = (value: number) => {
    if (!padMinutes) return fmtTime(value);
    const safe = Number.isFinite(value) && value > 0 ? value : 0;
    const minutes = Math.floor(safe / 60).toString().padStart(2, "0");
    const seconds = Math.floor(safe % 60).toString().padStart(2, "0");
    return `${minutes}:${seconds}`;
  };
  return <span {...props}>{format(time)}{duration !== undefined && <> / {format(duration)}</>}</span>;
}
