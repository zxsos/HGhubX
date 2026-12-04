import { useEffect, useRef, useState } from "react";
import { api } from "../shared/api/api";
import { tr } from "../shared/i18n";
import { useContentPreferences } from "../shared/model/contentPreferences";
import type { Detail } from "../shared/api/types";
import type { TvContent, TvProgress } from "./model";
import { useTv } from "./TvProvider";
import { focusElement, useRemoteScope } from "./remote";
import { TvCoverImg, TvModal } from "./ui";
import { detailContent, failureMessage, postParts, videoParts, type TvPart } from "./player/content";
import { hasPlaybackCapability } from "../shared/lib/demoSource";
import "./player/player.css";

type Props = {
  content: TvContent;
  sourceKey: string;
  progress?: TvProgress;
  favorite: boolean;
  onFavorite: (content: TvContent) => void | Promise<void>;
  onPlay: (content: TvContent, part: string, resumeSeconds?: number) => void;
  onBack: () => void;
  onMetadata?: (content: TvContent) => void;
};

type Loaded = { request: string; content: TvContent; parts: TvPart[] };

export default function DetailPage({ content, sourceKey, progress, favorite, onFavorite, onPlay, onBack, onMetadata }: Props) {
  const { activeSource } = useTv();
  const preferences = useContentPreferences();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  const allowPosts = !activeSource || activeSource.capabilities.posts;
  const allowEpisodes = !activeSource || activeSource.capabilities.detail.episodes;
  const allowPlayback = !activeSource || hasPlaybackCapability(activeSource.capabilities);
  const [retry, setRetry] = useState(0);
  const [more, setMore] = useState(false);
  const [synopsis, setSynopsis] = useState(false);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [favoritePending, setFavoritePending] = useState(false);
  const [demoNotice, setDemoNotice] = useState("");
  const transportEpoch = useRef(0);
  const playBtnRef = useRef<HTMLButtonElement>(null);
  const autoFocusedRef = useRef("");
  const key = `${content.kind}:${content.id}`;
  const sourceReady = !!sourceKey.split("@")[0];
  const request = `${sourceKey}:${key}:${preferences.revision}:${retry}`;
  const latest = useRef({ request, onMetadata }); latest.current = { request, onMetadata };
  const displayed = sourceReady && loaded?.request === request ? loaded : null;
  const item = displayed?.content ?? { ...content, title: tr("正在读取当前来源…"), cover: "", description: undefined, score: undefined };
  const blocked = preferences.blockReason(item.tags);

  useEffect(() => {
    const changed = () => { transportEpoch.current++; setLoaded(null); setMore(false); setSynopsis(false); };
    window.addEventListener("hg:line-changed", changed);
    window.addEventListener("hg:proxy-changed", changed);
    return () => { window.removeEventListener("hg:line-changed", changed); window.removeEventListener("hg:proxy-changed", changed); };
  }, []);

  useEffect(() => {
    let alive = true;
    const transport = transportEpoch.current;
    setError("");
    const current = () => alive && latest.current.request === request && transport === transportEpoch.current;
    if (!sourceReady || preferences.blockReason(content.tags)) return;
    if (content.kind === "post" && !allowPosts) {
      setError(tr("当前视频源不支持图文帖子"));
      return;
    }
    void (async () => {
      const value = content.kind === "video" ? await api.video(content.id) : await api.post(content.id);
      if (!current()) return;
      if (value.id !== content.id) throw new Error(tr("详情信息已变化，请重试"));
      const resolved = detailContent(content, value);
      latest.current.onMetadata?.(resolved);
      if (preferences.blockReason(resolved.tags)) {
        setLoaded({ request, content: resolved, parts: [] }); return;
      }
      if (content.kind === "video") {
        setLoaded({ request, content: resolved, parts: videoParts(value as Detail) });
      } else {
        // Resolve segment identities only. The URLs stay in this request and are never saved.
        const playback = await api.postPlayback(content.id);
        if (!current() || preferences.blockReason(resolved.tags)) return;
        const parts = postParts(playback.videos);
        if (!parts.length) throw new Error(tr("暂未确认可播放的视频分段，请重试"));
        setLoaded({ request, content: resolved, parts });
      }
    })().catch(cause => { if (current()) setError(failureMessage(cause, tr("详情加载失败，请重试"))); });
    return () => { alive = false; };
  }, [request, allowPosts]);

  useEffect(() => { setMore(false); setSynopsis(false); setSelectedTags([]); setDemoNotice(""); }, [key, sourceKey, preferences.revision]);
  useRemoteScope({ id: `detail:${key}`, priority: 20, onKey: remote => {
    if (remote === "back") { onBack(); return true; }
    return false;
  } });

  const parts = displayed?.parts ?? [];
  const matchedIndex = progress?.key === key ? parts.findIndex(part => part.id === progress.part) : -1;
  const matchedPart = matchedIndex >= 0 ? parts[matchedIndex] : undefined;
  const resumable = !!matchedPart;
  const finishedCurrent = resumable && !!matchedPart?.duration && matchedPart.duration > 0
    && progress!.seconds >= Math.max(1, matchedPart.duration - 3);
  const nextPart = finishedCurrent ? parts[matchedIndex + 1] : undefined;
  const resumeSeconds = resumable && !finishedCurrent && progress!.seconds > 0 ? progress!.seconds : 0;
  const firstPart = nextPart ? nextPart.id : resumable ? progress!.part : parts[0]?.id;
  useEffect(() => {
    if (!displayed || !firstPart || !allowPlayback || blocked) return;
    if (autoFocusedRef.current === request) return;
    autoFocusedRef.current = request;
    const active = document.activeElement as HTMLElement | null;
    const activeId = active?.getAttribute("data-tv-focus");
    if (!active || active === document.body || activeId === `detail:${key}:back`) {
      focusElement(playBtnRef.current);
    }
  }, [displayed, firstPart, allowPlayback, blocked, request, key]);
  const toggleFavorite = async () => {
    if (!displayed || favoritePending) return;
    setFavoritePending(true);
    try { await onFavorite(item); }
    catch (cause) { setError(failureMessage(cause, tr("收藏保存失败，请重试"))); }
    finally { setFavoritePending(false); }
  };
  const partsSummary = parts.length
    ? (content.kind === "post" ? tr("{0} 个视频分段", parts.length) : tr("{0} 集", parts.length))
    : displayed ? tr("暂无可播放剧集") : tr("正在读取详情");

  return <section className="tv-detail" aria-label={tr("作品详情")}>
    <div data-tv-region="detail-back"><button data-tv-focus={`detail:${key}:back`} onClick={onBack}>{tr("返回列表")}</button></div>
    {blocked ? <div className="tv-detail-message" role="status"><h1>{tr("内容已屏蔽")}</h1><p>{blocked}</p><p>{tr("你可以在设置中调整标签偏好。")}</p></div> : <>
      <div className="tv-detail-hero">
        <div className={`tv-detail-cover ${content.kind === "post" ? "tv-detail-cover-wide" : ""}`}>
          {displayed && item.cover ? <TvCoverImg src={item.cover} fallbacks={item.coverFallbacks} alt={tr("{0}封面", item.title)} fallback={<span>{tr("暂无封面")}</span>} /> : <span>{tr("暂无封面")}</span>}
        </div>
        <div className="tv-detail-copy">
          <h1>{item.title}</h1>
          <p className="tv-detail-meta">{item.score ? tr("{0} 分 · {1}", item.score.toFixed(1), partsSummary) : partsSummary}</p>
          {item.description && <p className="tv-detail-description">{item.description}</p>}
          <div className="tv-detail-tags" aria-label={tr("标签")}>{displayed?.content.tags.map(tag => <span key={tag}>{tag}</span>)}</div>
          <div className="tv-detail-actions" data-tv-region="detail-actions">
            <button ref={playBtnRef} data-tv-initial="" data-tv-focus={`detail:${key}:play`} className="tv-primary" disabled={!firstPart || !allowPlayback} onClick={() => firstPart && allowPlayback && onPlay(item, firstPart, resumeSeconds)}>{!allowPlayback ? tr("暂不提供播放") : resumeSeconds > 0 || nextPart ? tr("继续观看") : resumable && progress!.seconds > 0 ? tr("重新播放") : tr("播放")}</button>
            <button data-tv-focus={`detail:${key}:favorite`} aria-pressed={favorite} disabled={!displayed || favoritePending} onClick={() => void toggleFavorite()}>{favorite ? tr("取消收藏") : tr("收藏")}</button>
            {(content.kind === "post" || allowEpisodes) && <button data-tv-focus={`detail:${key}:episodes`} disabled={!parts.length} onClick={() => focusElement(document.querySelector<HTMLButtonElement>(".tv-detail-episodes [data-tv-focus]"))}>{content.kind === "post" ? tr("选择分段") : tr("选集")}</button>}
            {item.description && <button data-tv-focus={`detail:${key}:synopsis`} disabled={!displayed} onClick={() => setSynopsis(true)}>{tr("简介")}</button>}
            <button data-tv-focus={`detail:${key}:more`} disabled={!displayed || !item.tags.length} onClick={() => { setSelectedTags([]); setMore(true); }}>{tr("更多")}</button>
          </div>
          {!allowPlayback && displayed && demoNotice && (
            <p className="tv-detail-demo-note" role="status">{demoNotice}</p>
          )}
        </div>
      </div>
      {error ? <div className="tv-detail-message" role="alert"><p>{error}</p><div data-tv-region="detail-retry"><button data-tv-focus={`detail:${key}:retry`} onClick={() => setRetry(value => value + 1)}>{tr("重试")}</button></div></div> : !displayed ? <p role="status">{tr("正在加载详情…")}</p> : null}
      {!!parts.length && (content.kind === "post" || allowEpisodes) && <div className="tv-detail-episodes"><h2>{content.kind === "post" ? tr("视频分段") : tr("剧集")}</h2><div className="tv-detail-episode-grid" data-tv-region="detail-episodes" data-tv-columns="5">
        {parts.map(part => {
          const partResume = progress?.key === key && progress.part === part.id
            && !(part.duration && part.duration > 0 && progress.seconds >= Math.max(1, part.duration - 3))
            ? progress.seconds : 0;
          return <button key={part.id} data-tv-focus={`detail:${key}:part:${part.id}`} title={part.label} aria-disabled={!allowPlayback || undefined} className={!allowPlayback ? "tv-episode-disabled" : undefined} onClick={() => { if (!allowPlayback) { setDemoNotice(tr("暂不提供播放")); return; } onPlay(item, part.id, partResume); }}><span>{part.label}</span>{resumable && progress!.part === part.id ? <small>{tr("上次观看")}</small> : null}</button>;
        })}
      </div></div>}
    </>}
    {synopsis && !blocked && item.description && <TvModal id={`detail-synopsis:${key}`} title={tr("简介")} onClose={() => setSynopsis(false)}>
      <div data-tv-focus="detail-synopsis-text" data-tv-scroll tabIndex={0} className="tv-agreement-review tv-detail-synopsis">{item.description}</div>
    </TvModal>}
    {more && !blocked && <TvModal id={`detail-tags:${key}`} title={tr("屏蔽标签")} onClose={() => setMore(false)}>
      <p>{tr("选择当前作品的标签。屏蔽后，相关内容会立即隐藏。")}</p>
      <div data-tv-region="detail-tag-options" data-tv-columns="3" className="tv-detail-tag-grid">{item.tags.map(tag => <button key={tag} data-tv-focus={`block:${tag}`} aria-pressed={selectedTags.includes(tag)} onClick={() => setSelectedTags(previous => previous.includes(tag) ? previous.filter(value => value !== tag) : [...previous, tag])}>{selectedTags.includes(tag) ? tr("已选 · {0}", tag) : tag}</button>)}</div>
      <div data-tv-region="detail-tag-confirm"><button data-tv-focus="block-confirm" disabled={!selectedTags.length} onClick={() => { preferences.blockTags(selectedTags); setMore(false); }}>{tr("屏蔽所选标签")}</button><button data-tv-focus="block-cancel" onClick={() => setMore(false)}>{tr("取消")}</button></div>
    </TvModal>}
  </section>;
}
