import { Button, Form, Input, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { api, fmt, isMobile } from "../../shared/api/api";
import type { HotSearchVideo, Post, RankItem, VideoCard } from "../../shared/api/types";
import { useAccountScope, useNavigationActions, useNavigationStack, useSearchHistory, useSourceState } from "../../shared/model/store";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { useAutoLoadMore } from "../../shared/lib/useAutoLoadMore";
import { MediaCard, Masonry, RankRow, VirtualMediaGrid, type RankRowItem } from "../../shared/ui/cards";
import { FilteredContent } from "../../shared/ui/FilteredContent";
import { Empty, PosterGridSkeleton } from "../../shared/ui/ui";
import { ErrorRecoveryActions } from "../../shared/ui/ErrorRecoveryActions";
import { ActiveSourcePill } from "../../shared/ui/ActiveSourcePill";
import { ScrollEdgeButtons } from "../../shared/ui/ScrollEdgeButtons";
import { useSearchResults } from "./useSearchResults";
import { SearchTags } from "./SearchTags";
import { SearchAuthors } from "../authors/SearchAuthors";
import { SearchHistory } from "./SearchHistory";
import { useTabSwipe } from "../../shared/ui/hooks/useTabSwipe";
import { IBack, IChevR, IClose, IFireF, IPlayF, IRefresh, ISearch, ITrophy } from "../../shared/ui/icons";
import { tr, N_ } from "../../shared/i18n";

const SEARCH_COUNT_SENTINEL = "\x1e__HG_COUNT__\x1e";
function renderSearchLoadedSummary(keyword: string, count: number, total: number | null, kindLabel: string) {
  const countText = `${count}${total !== null ? ` / ${total}` : ""}`;
  const template = tr("search.loadedSummary", keyword, SEARCH_COUNT_SENTINEL, kindLabel);
  const parts = template.split(SEARCH_COUNT_SENTINEL);
  if (parts.length !== 2) return tr("search.loadedSummary", keyword, countText, kindLabel);
  return <>{parts[0]}<span className="text-primary font-bold tabular-nums">{countText}</span>{parts[1]}</>;
}

const getSearchPostKey = (post: Post) => post.id;

export default function Search({ active, wide }: { active: boolean; wide: boolean }) {
  const { push } = useNavigationActions();
  const handleOpenPost = useCallback((id: number) => push({ kind: "post", id }), [push]);
  const renderSearchPostCard = useCallback((post: Post) => (
    <MediaCard itemId={post.id} title={post.title} cover={post.cover} coverFallbacks={post.cover_fallbacks} coverRole="post" subtitle={tr("common.views", fmt(post.hot))} onOpenId={handleOpenPost} />
  ), [handleOpenPost]);
  const { searchHist, addSearch, removeSearch, clearSearchHist } = useSearchHistory();
  const { lineEpoch, capabilities } = useSourceState();
  const { accountScope } = useAccountScope();
  const { preferences } = useContentPreferences();
  const filtering = !preferences.paused && (preferences.blockedTags.length > 0 || preferences.hideUntagged);
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [tab, setTab] = useState<"video" | "post">("video");
  const [scrolled, setScrolled] = useState(false);
  const results = useSearchResults();
  const { result, request, loading, error: err } = results;
  const items = result?.kind === "video" ? result.items as VideoCard[] : [];
  const posts = result?.kind === "post" ? result.items as Post[] : [];
  const count = result?.items.length ?? 0;
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const resetSearchRef = useRef<(focus?: boolean) => void>(() => {});
  const [hotVideos, setHotVideos] = useState<HotSearchVideo[]>([]);
  const [hotLoading, setHotLoading] = useState(false);
  const [hotError, setHotError] = useState<string | null>(null);
  const [hotTagState, setHotTagState] = useState<{
    epoch: number;
    tags: Record<number, readonly string[]>;
    failed: number[];
    retry: number;
  }>({ epoch: lineEpoch, tags: {}, failed: [], retry: 0 });
  const hotBusy = useRef(false);
  const hotSeq = useRef(0);
  const hotEpoch = useRef(lineEpoch);
  const hotLoadedAt = useRef(0);
  const aliveRef = useRef(true);
  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);
  useEffect(() => {
    const reset = () => resetSearchRef.current(false);
    window.addEventListener("hg:search-reset", reset);
    return () => window.removeEventListener("hg:search-reset", reset);
  }, []);

  /* 移动端进入搜索页不自动聚焦：iOS 会立刻弹键盘遮住内容（#20）。
     桌面端没有软键盘，聚焦便于直接打字。 */
  useEffect(() => {
    if (active && !isMobile) inputRef.current?.focus();
  }, [active]);

  const refreshHot = async (force = false) => {
    if (hotBusy.current && !force) return;
    const seq = ++hotSeq.current;
    const reqEpoch = hotEpoch.current;
    hotBusy.current = true;
    setHotLoading(true);
    setHotError(null);
    try {
      const res = await api.searchHot();
      if (!aliveRef.current || seq !== hotSeq.current || reqEpoch !== hotEpoch.current) return;
      setHotVideos(res.items);
      hotLoadedAt.current = Date.now();
    } catch (e) {
      if (!aliveRef.current || seq !== hotSeq.current || reqEpoch !== hotEpoch.current) return;
      setHotError(e instanceof Error ? e.message : tr("search.failedToLoadTrendingSearchesPlease"));
    } finally {
      if (seq === hotSeq.current) {
        hotBusy.current = false;
        if (aliveRef.current) setHotLoading(false);
      }
    }
  };
  useEffect(() => {
    const epochChanged = hotEpoch.current !== lineEpoch;
    if (epochChanged) {
      hotEpoch.current = lineEpoch;
      hotLoadedAt.current = 0;
      hotBusy.current = false;
      setHotVideos([]);
      setHotError(null);
    }
    if (!capabilities.catalog.rankings) return;
    // Reuse the ranking briefly when switching tabs; refresh it after the short cache expires.
    if (active && (epochChanged || Date.now() - hotLoadedAt.current > 60_000)) void refreshHot(epochChanged);
  }, [active, lineEpoch, capabilities.catalog.rankings]);

  useEffect(() => {
    if (!capabilities.posts && tab === "post") setTab("video");
  }, [capabilities.posts, tab]);

  const changeTab = (next: "video" | "post") => {
    if (next === tab) return;
    setTab(next);
    if (submitted) results.search(submitted, next, true);
  };

  const submit = (keyword: string) => {
    const k = keyword.trim();
    if (!k) return;
    setQ(k);
    setSubmitted(k);
    addSearch(k);
    results.search(k, tab);
  };

  const resetSearch = (focus = true) => {
    results.clear();
    setQ("");
    setSubmitted("");
    setTab("video");
    if (focus) inputRef.current?.focus();
    else inputRef.current?.blur();
    scrollRef.current?.scrollTo({ top: 0 });
  };
  resetSearchRef.current = resetSearch;

  const querying = submitted.length > 0;
  const tabSwipe = useTabSwipe<HTMLDivElement>({
    rootRef: scrollRef,
    tabIndex: querying && capabilities.posts && tab === "post" ? 1 : 0,
    tabCount: querying && capabilities.posts ? 2 : 1,
    onTabChange: index => { if (capabilities.posts) changeTab(index === 0 ? "video" : "post"); },
  });
  const currentHotTags = hotTagState.epoch === lineEpoch ? hotTagState.tags : {};
  const currentHotFailed = hotTagState.epoch === lineEpoch ? hotTagState.failed : [];
  const hotFailedSet = new Set(currentHotFailed);
  const missingHotIds = filtering
    ? hotVideos.map(v => v.video_id).filter(id => !(id in currentHotTags) && !hotFailedSet.has(id))
    : [];
  const missingHotKey = missingHotIds.join(",");
  const hotTagPending = filtering && missingHotIds.length > 0;

  /* 热搜榜不含标签；仅在开启屏蔽规则时按当前线路并发补查详情标签，未核验前不提前展示。 */
  useEffect(() => {
    if (!active || querying || !filtering || !missingHotIds.length) return;
    let cancelled = false;
    const reqEpoch = lineEpoch;
    const queue = [...missingHotIds];
    const loaded: Record<number, readonly string[]> = {};
    const failed: number[] = [];
    const worker = async () => {
      while (!cancelled && queue.length > 0) {
        const id = queue.shift()!;
        try {
          const detail = await api.video(id);
          if (detail && typeof detail === "object") loaded[id] = Array.isArray(detail.tags) ? detail.tags : [];
          else failed.push(id);
        } catch {
          failed.push(id);
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, queue.length) }, () => worker())).then(() => {
      if (cancelled || !aliveRef.current || hotEpoch.current !== reqEpoch) return;
      setHotTagState(prev => {
        const baseTags = prev.epoch === reqEpoch ? prev.tags : {};
        const baseFailed = prev.epoch === reqEpoch ? prev.failed : [];
        const nextTags = { ...baseTags, ...loaded };
        const nextFailed = [...new Set([...baseFailed.filter(id => !(id in nextTags)), ...failed])];
        return { epoch: reqEpoch, tags: nextTags, failed: nextFailed, retry: prev.retry };
      });
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, querying, filtering, lineEpoch, missingHotKey, hotTagState.retry]);

  const verifiedHotVideos = filtering
    ? hotVideos.filter(v => v.video_id in currentHotTags).map(v => ({ ...v, tags: currentHotTags[v.video_id] }))
    : hotVideos.map(v => ({ ...v, tags: undefined as readonly string[] | undefined }));

  const renderHotList = (list: typeof verifiedHotVideos) => list.length > 0 ? (
    <ol className="ios-search-hot-grid mt-2.5" aria-busy={hotLoading || hotTagPending}>
      {list.map((video, i) => (
        <li key={video.video_id} className="min-w-0">
          <Button aria-label={tr("search.play", video.title)} title={video.title} className="ios-search-hot-item"
            onClick={() => push({ kind: "feed", videoIds: list.map(item => item.video_id), index: i, title: tr("search.trendingSearches") })}>
            <span aria-hidden="true" className={`ios-search-hot-rank ${i < 3 ? "text-primary" : "text-mut"}`}>{String(i + 1).padStart(2, "0")}</span>
            <span className="ios-search-hot-title">{video.title}</span>
            {video.plays && <span className="ios-search-hot-plays"><IPlayF size={9} />{video.plays}</span>}
            <IChevR size={14} className="ios-search-hot-arrow text-mut" />
          </Button>
        </li>
      ))}
    </ol>
  ) : null;

  const canAutoLoad = Boolean(
    active && submitted && result && result.keyword === submitted && result.kind === tab
    && result.page < result.pages && !loading && !err && !results.autoLoadPaused,
  );
  useAutoLoadMore({
    scrollRef,
    sentinelRef,
    enabled: canAutoLoad,
    watchKey: `${result?.page ?? 0}:${result?.pages ?? 0}:${count}`,
    onLoadMore: () => results.loadMore(),
    rootMargin: "300px",
  });

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
        <div className="flex items-center justify-between gap-3">
          <h1 className="ios-page-title">{tr("common.search")}</h1>
          {isMobile && <ActiveSourcePill />}
        </div>
        {/* 搜索栏 */}
        <div className="mt-3.5 flex items-center gap-2.5">
          <Form className="ios-search-form flex-1 min-w-0 flex items-center gap-2"
            onSubmit={(e) => { e.preventDefault(); submit(q); }}>
            <ISearch size={17} className="text-mut shrink-0" />
            <Input aria-label={capabilities.posts ? tr("search.searchVideosPostsTags") : tr("search.searchVideosTags")} ref={inputRef} value={q}
              onChange={(e) => {
                const next = e.target.value;
                setQ(next);
                if (!next && submitted) { setSubmitted(""); results.clear(); }
              }}
              placeholder={capabilities.posts ? tr("search.searchVideosPostsTags") : tr("search.searchVideosTags")}
              className={`flex-1 min-w-0 bg-transparent ${isMobile ? "text-[16px]" : "text-[16px] sm:text-[14px]"} text-on placeholder-dim outline-none`} />
            {(q || submitted) && <Button aria-label={tr("common.clearSearch")} type="button" onClick={() => resetSearch()} className="ios-icon-button ios-search-clear"><IClose size={16} /></Button>}
          </Form>
          {isMobile && capabilities.catalog.rankings && (
            <Button onClick={() => push({ kind: "ranks" })} aria-label={tr("app.rankings")}
              className="ios-icon-button ios-search-shortcut">
              <ITrophy size={19} />
            </Button>
          )}
        </div>
      </div>

      <div ref={scrollRef} {...tabSwipe} style={{ touchAction: "pan-y" }} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 4)} className={`flex-1 scroll-y pt-2 ${isMobile ? "pb-24" : "pb-8"}`}>
        {!querying ? (
          <>
            {capabilities.catalog.rankings && (
              <Surface role="region" aria-label={tr("search.trendingSearches")} className="mt-1 rounded-(--r-md) bg-s2 p-3.5 a-rise">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-on/90"><IFireF size={15} className="text-primary" />{tr("search.trendingSearches")}</h2>
                  <Button onClick={() => void refreshHot()} disabled={hotLoading} aria-label={tr("search.refreshTrendingSearches")}
                    className="-mr-2 px-2 inline-flex items-center justify-end gap-1 text-[12px] text-mut pressable">
                    {hotLoading ? <Loader className="w-3 h-3" /> : <IRefresh size={12} />}{hotLoading ? tr("search.refreshing") : tr("common.refresh")}
                  </Button>
                </div>
                {hotError && <p role="status" className="mt-2 text-[12px] text-mut leading-relaxed">
                  {hotVideos.length > 0 ? tr("search.refreshFailedKeepingPreviousRankings") : tr("search.trendingSearchesUnavailable")}{hotError}
                </p>}
                {hotVideos.length > 0 ? (
                  filtering ? (
                    <>
                      {hotTagPending && !verifiedHotVideos.length && (
                        <p role="status" className="mt-3 text-[12px] text-mut">{tr("search.checkingTrendingItemsAgainstBlocked")}</p>
                      )}
                      {verifiedHotVideos.length > 0 && (
                        <FilteredContent items={verifiedHotVideos} scopeKey={`hot:${lineEpoch}`} className="mt-3 mb-0 bg-s3/80">
                          {visible => renderHotList(visible)}
                        </FilteredContent>
                      )}
                      {!hotTagPending && currentHotFailed.length > 0 && (
                        <div role="status" className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[12px] text-mut">
                          <span>{tr("search.trendingItemsHeldBackDueTo", currentHotFailed.length)}</span>
                          <Button onClick={() => setHotTagState(prev => ({
                            epoch: lineEpoch,
                            tags: prev.epoch === lineEpoch ? prev.tags : {},
                            failed: [],
                            retry: prev.retry + 1,
                          }))} className="-mr-2 px-2 min-h-9 inline-flex items-center text-primary">{tr("search.retryVerification")}</Button>
                        </div>
                      )}
                    </>
                  ) : renderHotList(verifiedHotVideos)
                ) : !hotError && <p role="status" className="mt-3 text-[12px] text-mut">{hotLoading ? tr("common.loading") : tr("search.noTrendingVideos")}</p>}
              </Surface>
            )}

            {searchHist.length > 0 && (
              <Surface className="mt-4 rounded-(--r-md) bg-s2 p-3.5 a-rise">
                <SearchHistory items={searchHist} onPick={(h) => { setQ(h); submit(h); }} onRemove={removeSearch} onClear={clearSearchHist} />
              </Surface>
            )}

            {capabilities.catalog.tags && <SearchTags key={JSON.stringify([lineEpoch, accountScope])} active={active} />}

            {capabilities.catalog.authors && <SearchAuthors key={lineEpoch} active={active} />}
          </>
        ) : (
          <>
            {capabilities.posts && (
              <SegmentedControl className={`mt-1 mb-3 ${!isMobile ? "is-compact" : ""}`.trim()} aria-label={tr("search.searchResultType")} activeIndex={tab === "video" ? 0 : 1}>
                {([["video", tr("common.video")], ["post", tr("common.posts")]] as const).map(([k, label]) => (
                  <Button aria-pressed={tab === k} key={k} onClick={() => changeTab(k)}>{label}</Button>
                ))}
              </SegmentedControl>
            )}
            <div role="status" className="text-[12px] text-mut mb-2.5" aria-live="polite">
              {loading && <span className="block">{request?.page === 1 ? tr("search.searchingWithValue", submitted) : tr("search.loadingMore")}</span>}
              {result && renderSearchLoadedSummary(result.keyword, count, result.total, result.kind === "post" ? tr("common.posts") : tr("common.video"))}
            </div>
            {err && (
              <div role="alert" className="mb-3 space-y-2 text-[13px] text-danger">
                <div className="flex flex-wrap items-center gap-2">
                  <span>{tr("search.failedSummary", submitted, request?.page && request.page > 1 ? tr("account.failedToLoadMore") : tr("search.searchFailed"), err)}</span>
                  <Button onClick={results.retry} disabled={loading} className="px-3 text-primary">{tr("common.retry")}</Button>
                </div>
                {count === 0 && <ErrorRecoveryActions variant="surface" compact disabled={loading} error={err} onRetry={results.retry} className="justify-start" />}
              </div>
            )}
            <section aria-label={tr("search.searchResults")} aria-busy={loading}>
              {result && count > 0 ? <>
                {result.kind === "video" ? (
                  <Masonry videos={items} scopeKey={JSON.stringify([submitted, tab, result.keyword, result.kind])} wide={wide} onOpen={(v, visible) => push({ kind: "feed", videoIds: visible.map((x) => x.id), index: visible.findIndex((x) => x.id === v.id), title: tr("common.searchWithValue", result.keyword) })} />
                ) : (
                  <FilteredContent items={posts} scopeKey={JSON.stringify([submitted, tab, result.keyword, result.kind])}>{visible => (
                    <VirtualMediaGrid
                      items={visible}
                      wide={wide}
                      scopeKey={JSON.stringify([submitted, tab, result.keyword, result.kind])}
                      getKey={getSearchPostKey}
                      renderItem={renderSearchPostCard}
                    />
                  )}</FilteredContent>
                )}
                <div ref={sentinelRef} className="h-6" aria-hidden="true" />
                <div className="flex justify-center py-4">
                  {loading ? <Loader label={tr("search.updatingSearchResults")} className="w-6 h-6" />
                    : !err && result.keyword === submitted && (result.page < result.pages ? (
                      results.autoLoadPaused && <Button variant="secondary" onClick={() => results.loadMore(true)} className="text-[13px]">{tr("common.loadMore")}</Button>
                    ) : <span className="text-[12px] text-dim">{tr("category.youveReachedTheEnd")}</span>)}
                </div>
              </> : loading ? (
                <PosterGridSkeleton count={wide ? 10 : 6} wide={wide} />
              ) : !err && (
                <Empty icon={<ISearch size={26} />} title={tr("search.noMatchingContentFound")} sub={tr("search.tryAnotherKeyword")}
                  action={capabilities.catalog.rankings ? tr("search.viewRankings") : undefined}
                  onAction={capabilities.catalog.rankings ? () => push({ kind: "ranks" }) : undefined} />
              )}
            </section>
          </>
        )}
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="tab" active={active && querying && count > 0} />
    </div>
  );
}

/* ================= 排行榜 ================= */
const RANK_TABS = [
  { k: "hot", label: N_("search.topHits") },
  { k: "recommend", label: N_("search.recommended") },
  { k: "potential", label: N_("search.rising") },
] as const;

const RankGrid = memo(function RankGrid({ visible, metricMax, title, push }: {
  visible: RankItem[];
  metricMax: number;
  title: string;
  push: ReturnType<typeof useNavigationStack>["push"];
}) {
  const latestRef = useRef({ visible, title, push });
  latestRef.current = { visible, title, push };
  const handleOpenRank = useCallback((it: RankRowItem) => {
    const { visible: list, title: feedTitle, push: navPush } = latestRef.current;
    navPush({
      kind: "feed",
      videoIds: list.map((x) => x.video_id),
      index: list.findIndex((x) => x.video_id === it.video_id),
      title: feedTitle,
    });
  }, []);
  return (
    <div className="ios-rank-grid">
      {visible.map((it, index) => (
        <RankRow key={`${it.video_id}-${it.rank}`} item={it} metricMax={metricMax} priority={index < 4} onOpenRank={handleOpenRank} />
      ))}
    </div>
  );
});

export function RankPage({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { push, stack } = useNavigationStack();
  const { lineEpoch } = useSourceState();
  const showBack = isMobile || stack.length > 1;
  type RankKind = typeof RANK_TABS[number]["k"];
  type RankState = { items: RankItem[]; loadedAt: number; loading: boolean; error: string };
  const [tab, setTab] = useState<RankKind>("hot");
  const [scrolled, setScrolled] = useState(false);
  const [states, setStates] = useState<Partial<Record<RankKind, RankState>>>({});
  const cache = useRef<Partial<Record<RankKind, RankState>>>({});
  const pending = useRef(new Set<string>());
  const alive = useRef(true);
  const epochRef = useRef(lineEpoch);
  const pageRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = async (kind: RankKind) => {
    const reqEpoch = epochRef.current;
    const inflightKey = `${reqEpoch}:${kind}`;
    if (pending.current.has(inflightKey)) return;
    pending.current.add(inflightKey);
    const previous = cache.current[kind];
    const update = (state: RankState) => {
      cache.current[kind] = state;
      if (alive.current) setStates(current => ({ ...current, [kind]: state }));
    };
    update({ items: previous?.items ?? [], loadedAt: previous?.loadedAt ?? 0, loading: true, error: "" });
    try {
      const res = await api.rank(kind);
      if (reqEpoch !== epochRef.current) return;
      update({ items: res?.items || [], loadedAt: Date.now(), loading: false, error: "" });
    } catch (error) {
      if (reqEpoch !== epochRef.current) return;
      update({ items: previous?.items ?? [], loadedAt: previous?.loadedAt ?? 0, loading: false,
        error: error instanceof Error ? error.message : tr("search.failedToLoadRankingsPleaseRetry") });
    } finally { pending.current.delete(inflightKey); }
  };
  useEffect(() => {
    if (epochRef.current !== lineEpoch) {
      epochRef.current = lineEpoch;
      cache.current = {};
      pending.current.clear();
      setStates({});
    }
    if (!cache.current[tab]?.loadedAt || Date.now() - cache.current[tab]!.loadedAt > 60_000) void load(tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, lineEpoch]);
  const state = states[tab];
  const items = state?.items ?? [];
  const loading = state?.loading ?? true;
  const err = state?.error ?? "";
  const max = Math.max(1, ...items.map((x) => x.metric_value || 0));
  const meta = RANK_TABS.find((t) => t.k === tab)!;
  const tabIndex = RANK_TABS.findIndex(item => item.k === tab);
  const rankSwipe = useTabSwipe<HTMLDivElement>({
    rootRef: pageRef,
    tabIndex,
    tabCount: RANK_TABS.length,
    onTabChange: index => setTab(RANK_TABS[index].k),
    ignoreSelector: "input, textarea, select, [role=dialog], [data-tab-swipe-ignore], [data-rank-swipe-ignore]",
  });

  return (
    <div ref={pageRef} {...rankSwipe} style={{ touchAction: "pan-y" }}
      className="ios-page is-rank-page absolute inset-0 bg-bg flex flex-col">
      {showBack ? (
        <div className="ios-subpage-header shrink-0 relative overflow-hidden" style={{ paddingTop: "var(--sat, 0px)" }}>
          <div className="absolute inset-0 pointer-events-none" style={{ background: "radial-gradient(90% 120% at 100% 0%, var(--p-pc) 0%, transparent 60%)", opacity: 0.32 }} />
          <div className="ios-subpage-inner relative">
            <div className="ios-subpage-bar">
              <Button aria-label={tr("common.back")} onClick={onBack} className="ios-nav-btn"><IBack size={20} /></Button>
              <span className="w-9 h-9 rounded-[12px] bg-pc text-on-pc flex items-center justify-center shrink-0"><ITrophy size={19} /></span>
              <div className="flex-1 min-w-0">
                <h1 className="text-[17px] font-bold text-on leading-tight">{tr("app.rankings")}</h1>
                <div className="text-[12px] text-mut leading-tight mt-0.5">{tr(meta.label)}{items.length ? ` · TOP ${items.length}` : ""}</div>
              </div>
              <Button aria-label={tr("search.refreshRankings")} disabled={loading} onClick={() => void load(tab)} className="ios-nav-btn">
                {loading ? <Loader label={tr("search.updatingRankings")} className="w-4 h-4" /> : <IRefresh size={18} />}
              </Button>
            </div>
            <SegmentedControl className={`mb-3 ${!isMobile ? "is-compact" : ""}`.trim()} aria-label={tr("search.rankingType")} activeIndex={tabIndex}>
              {RANK_TABS.map((t) => (
                <Button aria-pressed={tab === t.k} key={t.k} onClick={() => setTab(t.k)}>{tr(t.label)}</Button>
              ))}
            </SegmentedControl>
          </div>
        </div>
      ) : (
        <div className={`ios-page-heading shrink-0 ${scrolled ? "is-scrolled" : ""}`}>
          <div className="flex items-center justify-between gap-3">
            <h1 className="ios-page-title text-on">{tr("app.rankings")}</h1>
            <Button aria-label={tr("search.refreshRankings")} disabled={loading} onClick={() => void load(tab)} className="ios-nav-btn">
              {loading ? <Loader label={tr("search.updatingRankings")} className="w-4 h-4" /> : <IRefresh size={18} />}
            </Button>
          </div>
          <SegmentedControl className={`mt-3.5 ${!isMobile ? "is-compact" : ""}`.trim()} aria-label={tr("search.rankingType")} activeIndex={tabIndex}>
            {RANK_TABS.map((t) => (
              <Button aria-pressed={tab === t.k} key={t.k} onClick={() => setTab(t.k)}>{tr(t.label)}</Button>
            ))}
          </SegmentedControl>
        </div>
      )}

      <div ref={scrollRef} onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 4)} className="flex-1 scroll-y pt-3.5 pb-8">
        {err && (
          <div role="alert" className="mb-3 space-y-2 text-[13px] text-danger">
            <div className="flex flex-wrap items-center gap-2">
              <span>{tr("search.failedToLoadRankings", err, items.length > 0 ? tr("search.previousRankingsRetained") : "")}</span>
              <Button onClick={() => void load(tab)} disabled={loading} className="px-3 text-primary">{tr("common.retry")}</Button>
            </div>
            {items.length === 0 && <ErrorRecoveryActions variant="surface" compact disabled={loading} error={err} onRetry={() => void load(tab)} className="justify-start" />}
          </div>
        )}
        <section aria-label={tr(meta.label)} aria-busy={loading}>
          {items.length > 0 ? <>
            {loading && <p role="status" className="text-[12px] text-mut mb-2">{tr("search.refreshingShowingPreviousRankings")}</p>}
            <FilteredContent items={items} scopeKey={tab}>{visible => (
              <RankGrid visible={visible} metricMax={max} title={tr(meta.label)} push={push} />
            )}</FilteredContent>
          </> : loading ? (
            <div className="flex justify-center py-12"><Loader label={tr("search.loadingRankings")} className="w-8 h-8" /></div>
          ) : !err && (
            <Empty icon={<ITrophy size={26} />} title={tr("search.rankingsAreCurrentlyEmpty")} action={tr("common.refresh")} onAction={() => void load(tab)} />
          )}
        </section>
        {wide && <div className="h-2" />}
      </div>
      <ScrollEdgeButtons target={scrollRef} inset="page" />
    </div>
  );
}
