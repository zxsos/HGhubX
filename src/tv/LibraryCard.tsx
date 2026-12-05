import { useEffect, useRef, useState } from "react";
import { fmtTime } from "../shared/api/api";
import { tr } from "../shared/i18n";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { contentKey, needsLibraryMetadata, type TvContent, type TvProgress } from "./model";
import { loadLibraryMetadata } from "./libraryMetadata";
import { useTv } from "./TvProvider";
import { TvCoverImg } from "./ui";

function formatPartLabel(kind: TvContent["kind"], part: string) {
  if (kind === "post") {
    const idx = Number(part);
    return Number.isInteger(idx) && idx >= 0 ? tr("tv.segment", idx + 1) : tr("tv.segment", part);
  }
  return tr("common.ep", part);
}

export function computeProgressRatio(progress?: TvProgress): number | undefined {
  if (!progress || !Number.isFinite(progress.duration) || !Number.isFinite(progress.seconds)) return undefined;
  if (progress.duration <= 0 || progress.seconds <= 0) return undefined;
  return Math.max(0.02, Math.min(1, progress.seconds / progress.duration));
}

export function formatLibraryProgress(content: TvContent, progress: TvProgress, showNewHint = false): string {
  const watchedEp = content.kind === "video" ? Number(progress.part) || 0 : 0;
  const finishedPart = progress.duration > 0 && progress.seconds >= Math.max(1, progress.duration - 3);
  const base = finishedPart && watchedEp > 0
    ? tr("shared.finishedEp", watchedEp)
    : `${formatPartLabel(content.kind, progress.part)} · ${fmtTime(progress.seconds)}`;
  if (showNewHint && watchedEp > 0 && content.episodeCount && content.episodeCount > watchedEp && finishedPart) {
    return tr("tv.new", base, content.episodeCount - watchedEp);
  }
  return base;
}

export function LibraryCard({
  content,
  onOpen,
  active,
  progress,
  resumeText,
  onFocusCard,
}: {
  content: TvContent;
  onOpen: (content: TvContent) => void;
  active: boolean;
  progress?: number;
  resumeText?: string;
  onFocusCard?: () => void;
}) {
  const { source, sourceKey, activeSource } = useTv(), preferences = useContentPreferences();
  const root = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false), [foreground, setForeground] = useState(!document.hidden);
  const [attempt, setAttempt] = useState(0), [failed, setFailed] = useState("");
  const missing = needsLibraryMetadata(content), key = contentKey(content);
  const request = `${key}:${sourceKey}:${preferences.revision}:${attempt}`;
  // Unknown tags in a legacy record must first be resolved. Once known, the
  // ordinary block rules decide if any title/cover can be mounted.
  const blockedKnownTags = content.tags.length > 0 && !!preferences.blockReason(content.tags);
  const postSupported = content.kind !== "post" || !activeSource || activeSource.capabilities.posts;
  const eligible = missing && active && visible && foreground && !!source && !blockedKnownTags && postSupported;
  const latest = useRef({ request, eligible }); latest.current = { request, eligible };
  const error = failed === request;
  useEffect(() => {
    const changed = () => setForeground(!document.hidden);
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  useEffect(() => {
    if (!active || !missing || !root.current) { setVisible(false); return; }
    if (typeof IntersectionObserver !== "function") { setVisible(true); return; }
    const element = root.current;
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting && entry.intersectionRatio > 0)));
    observer.observe(element);
    return () => observer.disconnect();
  }, [active, missing]);
  useEffect(() => {
    if (!eligible || error) return;
    let alive = true;
    const current = () => alive && latest.current.request === request && latest.current.eligible;
    void loadLibraryMetadata(content, source, current).catch(() => { if (current()) setFailed(request); });
    return () => { alive = false; };
  }, [eligible, error, request, source]);

  const unresolved = missing && !blockedKnownTags;
  const blocked = !unresolved && Boolean(preferences.blockReason(content.tags));
  const clampedProgress = !blocked && typeof progress === "number" && Number.isFinite(progress) && progress > 0
    ? Math.max(0.02, Math.min(1, progress))
    : 0;

  return (
    <div ref={root} style={{ minWidth: 0 }}>
      {unresolved ? (
        <button
          type="button"
          className={`tv-card ${content.kind === "post" ? "tv-card-wide" : ""}`}
          data-tv-focus={key}
          aria-label={error ? tr("tv.failedToLoadInfoConfirmTo") : tr("tv.loadingTitleInfo")}
          onFocus={onFocusCard}
          onClick={() => { if (error) setAttempt(value => value + 1); else onOpen(content); }}
        >
          <div className="tv-card-art">
            <span className="tv-neutral">{error ? tr("common.retry") : tr("common.loading")}</span>
            {clampedProgress > 0 && (
              <span className="tv-card-progress" aria-hidden="true">
                <span className="tv-card-progress-fill" style={{ transform: `scaleX(${clampedProgress})` }} />
              </span>
            )}
          </div>
          <strong>{error ? tr("tv.failedToLoadInfo") : tr("tv.loadingTitleInfoPending")}</strong>
          {error && <small>{tr("tv.pressOkToRetry")}</small>}
          {!error && resumeText && <span className="tv-card-resume">{resumeText}</span>}
        </button>
      ) : (
        <button
          type="button"
          className={`tv-card ${content.kind === "post" ? "tv-card-wide" : ""}`}
          data-tv-focus={key}
          aria-label={blocked ? tr("tv.blockedContent") : content.title}
          onFocus={onFocusCard}
          onClick={() => onOpen(content)}
        >
          <div className="tv-card-art">
            {blocked ? (
              <span className="tv-neutral">{tr("tv.blocked")}</span>
            ) : (
              <TvCoverImg
                src={content.cover}
                fallbacks={content.coverFallbacks}
                loading="lazy"
                adaptive={content.kind !== "post"}
                fallback={<span className="tv-neutral">{tr("tv.noCover")}</span>}
              />
            )}
            {!blocked && !!content.score && <span className="tv-score">{content.score.toFixed(1)}</span>}
            {clampedProgress > 0 && (
              <span className="tv-card-progress" aria-hidden="true">
                <span className="tv-card-progress-fill" style={{ transform: `scaleX(${clampedProgress})` }} />
              </span>
            )}
          </div>
          <strong>{blocked ? tr("tv.blockedContent") : content.title}</strong>
          <small>
            {blocked
              ? tr("tv.recordKept")
              : content.kind === "post"
                ? tr("common.posts")
                : content.episodeCount
                  ? tr("tv.eps", content.episodeCount)
                  : tr("tv.viewDetails")}
          </small>
          {!blocked && resumeText && <span className="tv-card-resume">{resumeText}</span>}
        </button>
      )}
    </div>
  );
}
