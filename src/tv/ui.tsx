import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { coverCandidates } from "../shared/api/api";
import { tr } from "../shared/i18n";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { contentKey, type TvContent } from "./model";
import { focusElement, focusables, useRemoteScope } from "./remote";

function TvCoverImageLoad({ urls, alt, loading, fallback }: {
  urls: string[]; alt: string; loading?: "lazy" | "eager"; fallback?: ReactNode;
}) {
  const [index, setIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  const url = urls[index] ?? "";
  if (!url || failed) return <>{fallback ?? null}</>;
  return (
    <img src={url} alt={alt} loading={loading} onError={() => {
      if (index < urls.length - 1) setIndex(index + 1);
      else setFailed(true);
    }} />
  );
}

/** 渲染 TV 端封面，主地址加载失败时按顺序尝试源声明的备选封面。 */
export function TvCoverImg({ src, fallbacks, alt = "", loading, fallback }: {
  src: string; fallbacks?: readonly string[]; alt?: string; loading?: "lazy" | "eager"; fallback?: ReactNode;
}) {
  const urls = coverCandidates(src, fallbacks);
  if (!urls.length) return <>{fallback ?? null}</>;
  return <TvCoverImageLoad key={urls.join("\n")} urls={urls} alt={alt} loading={loading} fallback={fallback} />;
}

export function TvCard({ content, onOpen, placeholder = false }: { content: TvContent; onOpen: (content: TvContent) => void; placeholder?: boolean }) {
  const { blockReason } = useContentPreferences();
  const blocked = blockReason(content.tags);
  if (blocked && !placeholder) return null;
  return <button className={`tv-card ${content.kind === "post" ? "tv-card-wide" : ""}`} data-tv-focus={contentKey(content)} onClick={() => onOpen(content)} aria-label={blocked ? tr("tv.blockedContent") : content.title}>
    <div className="tv-card-art">{blocked ? <span className="tv-neutral">{tr("tv.blocked")}</span> : <TvCoverImg src={content.cover} fallbacks={content.coverFallbacks} loading="lazy" fallback={<span className="tv-neutral">{tr("tv.noCover")}</span>} />}
      {!blocked && !!content.score && <span className="tv-score">{content.score.toFixed(1)}</span>}</div>
    <strong>{blocked ? tr("tv.blockedContent") : content.title}</strong><small>{blocked ? tr("tv.recordKept") : content.kind === "post" ? tr("common.posts") : content.episodeCount ? tr("tv.eps", content.episodeCount) : tr("tv.viewDetails")}</small>
  </button>;
}
export function TvModal({ id, title, onClose, hideClose = false, compact = false, children }: { id: string; title: string; onClose: () => void; hideClose?: boolean; compact?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const trigger = document.activeElement as HTMLElement;
    const root = ref.current!;
    const preferred = root.querySelector<HTMLElement>("[data-tv-initial], [aria-pressed='true'], [aria-current='true']")
      || focusables(root).find(el => !el.closest("header"))
      || focusables(root)[0];
    focusElement(preferred);
    return () => {
      if (trigger?.isConnected) focusElement(trigger);
      if (document.activeElement !== trigger) {
        requestAnimationFrame(() => {
          const active = document.activeElement;
          if ((!active || active === document.body) && trigger?.isConnected) focusElement(trigger);
        });
      }
    };
  }, []);
  useRemoteScope({ id, priority: 100, onKey: key => { if (key === "back") { onClose(); return true; } } });
  return <div className="tv-modal-backdrop"><div ref={ref} data-tv-modal={id} className={compact ? "tv-modal tv-modal-compact" : "tv-modal"} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}>
    <header data-tv-region={`${id}-header`}><h2 id={`${id}-title`}>{title}</h2>{!hideClose && <button data-tv-focus={`${id}-close`} onClick={onClose}>{tr("common.close")}</button>}</header>{children}
  </div></div>;
}
export function TvStatus({ busy, error, onRetry, empty }: { busy?: boolean; error?: string; onRetry?: () => void; empty?: string }) {
  return <div className="tv-status" role="status">{busy ? tr("common.loadingPending") : error || empty}{!busy && error && onRetry && <button data-tv-focus="retry" onClick={onRetry}>{tr("common.retry")}</button>}</div>;
}
