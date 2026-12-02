import { Suspense, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject, type MutableRefObject } from "react";
import { Button, SegmentedControl } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { fmtTime } from "../../shared/api/api";
import { PlaybackProgress, PlaybackTime, type PlaybackClock, type VideoHandle } from "../playback";
import { IBoltF, IPauseF, IPlayF, IVol, IVolMute } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";

type SeatedTab = "detail" | "episodes" | "comments";

type Props = {
  topStageHeight: string;
  hingeGap: number;
  videoRef: RefObject<VideoHandle | null>;
  barRef: MutableRefObject<HTMLDivElement | null>;
  playbackClock: PlaybackClock;
  paused: boolean;
  duration: number;
  rate: number;
  effRate: number;
  setRate: (r: number) => void;
  onUnlockSpeed: () => void;
  muted: boolean;
  setMuted: (v: boolean) => void;
  activePct: number | null;
  scrubbing: boolean;
  onBarDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onBarMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onBarUp: (e: ReactPointerEvent<HTMLDivElement>, cancelled?: boolean) => void;
  canEpisodes: boolean;
  canComments: boolean;
  renderDetail: () => ReactNode;
  renderEpisodes: () => ReactNode;
  renderComments: () => ReactNode;
};

function DeckFallback() {
  return <div className="flex-1 grid place-items-center py-6"><Loader className="w-6 h-6 spinner" /></div>;
}

/**
 * Lower-half cinema control & panel deck for iPhone Duo Seated / Laptop half-folded pose
 * (`vertical-viewport-segments: 2`). Video stays cleanly in the upper half above the fold.
 */
export function DuoSeatedDeck({
  topStageHeight, hingeGap,
  videoRef, barRef, playbackClock, paused, duration, rate, effRate, setRate, onUnlockSpeed,
  muted, setMuted, activePct, scrubbing, onBarDown, onBarMove, onBarUp,
  canEpisodes, canComments, renderDetail, renderEpisodes, renderComments,
}: Props) {
  const availableTabs: readonly (readonly [SeatedTab, string])[] = [
    ["detail", tr("详情")],
    ...(canEpisodes ? ([["episodes", tr("选集")]] as const) : []),
    ...(canComments ? ([["comments", tr("评论")]] as const) : []),
  ];
  const [tab, setTab] = useState<SeatedTab>(canEpisodes ? "episodes" : "detail");
  const activeTab: SeatedTab = availableTabs.some(([k]) => k === tab) ? tab : "detail";

  const seekBy = (delta: number) => {
    const el = videoRef.current?.el();
    if (!el || !Number.isFinite(el.currentTime)) return;
    const max = duration > 0 ? duration : el.duration || 0;
    const next = Math.max(0, max > 0 ? Math.min(max, el.currentTime + delta) : el.currentTime + delta);
    videoRef.current?.seek(next, "seated_jump");
    playbackClock.publish(next);
  };

  return (
    <div className="duo-seated-deck" data-duo-seated-deck="true"
      style={{ height: `calc(100% - ${topStageHeight} - ${hingeGap}px)` }}>
      <div className="shrink-0 space-y-1.5">
        <div className="flex items-center gap-2.5 text-[12px] text-white/75 tabular-nums">
          {activePct !== null ? <span>{fmtTime(activePct * (duration || 0))}</span> : <PlaybackTime clock={playbackClock} duration={duration} />}
          <div ref={barRef} data-seek-bar data-scrubbing={scrubbing || undefined}
            className="relative flex-1 h-8 cursor-pointer"
            style={{ touchAction: "none" }}
            onPointerDown={onBarDown} onPointerMove={onBarMove} onPointerUp={(e) => onBarUp(e, false)} onPointerCancel={(e) => onBarUp(e, true)}>
            <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-1.5 rounded-full bg-white/20 overflow-hidden">
              <PlaybackProgress clock={playbackClock} duration={duration} preview={activePct} className="h-full rounded-full bg-white" />
            </div>
            <PlaybackProgress clock={playbackClock} duration={duration} preview={activePct} position
              className="absolute top-1/2 w-3.5 h-3.5 rounded-full bg-white shadow pointer-events-none"
              style={{ transform: "translate(-50%, -50%)" }} />
          </div>
          <span>{fmtTime(duration)}</span>
        </div>

        <div className="duo-seated-transport">
          <div className="flex items-center gap-1.5">
            <Button type="button" aria-label={paused ? tr("播放") : tr("暂停")} onClick={() => videoRef.current?.toggle()}
              className="duo-seated-btn pressable">
              {paused ? <IPlayF size={15} /> : <IPauseF size={15} />}
            </Button>
            <Button type="button" aria-label={tr("快退 10 秒")} onClick={() => seekBy(-10)} className="duo-seated-btn pressable">-10s</Button>
            <Button type="button" aria-label={tr("快进 10 秒")} onClick={() => seekBy(10)} className="duo-seated-btn pressable">+10s</Button>
            <Button type="button" aria-label={tr("切换倍速，当前 {0} 倍", effRate)}
              onClick={() => {
                onUnlockSpeed();
                const seq = [1, 1.25, 1.5, 2];
                setRate(seq[(seq.indexOf(rate) + 1) % seq.length]);
              }}
              className={`duo-seated-btn pressable ${effRate !== 1 ? "is-active" : ""}`}>
              <IBoltF size={12} />{effRate}x
            </Button>
            <Button type="button" aria-label={muted ? tr("取消静音") : tr("静音")} aria-pressed={muted}
              onClick={() => setMuted(!muted)} className="duo-seated-btn pressable">
              {muted ? <IVolMute size={15} /> : <IVol size={15} />}
            </Button>
          </div>
          {availableTabs.length > 1 && (
            <SegmentedControl className="min-w-[164px]" aria-label={tr("剧集面板")}
              activeIndex={Math.max(0, availableTabs.findIndex(([k]) => k === activeTab))}>
              {availableTabs.map(([k, label]) => (
                <Button key={k} type="button" aria-pressed={activeTab === k} onClick={() => setTab(k)}>{label}</Button>
              ))}
            </SegmentedControl>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-hidden rounded-[16px] bg-white/[.04] border border-white/10">
        <Suspense fallback={<DeckFallback />}>
          {activeTab === "episodes" && canEpisodes ? renderEpisodes()
            : activeTab === "comments" && canComments ? renderComments()
            : renderDetail()}
        </Suspense>
      </div>
    </div>
  );
}
