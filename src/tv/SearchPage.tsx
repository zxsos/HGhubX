import { memo, useCallback, useEffect, useRef, useState } from "react";
import { tr, trDynamic, useLocale } from "../shared/i18n";
import { TvCoverImg } from "./ui";
import { blockReason, useContentPreferences } from "../shared/model/contentPreferences";
import { contentKey, type TvContent } from "./model";
import { qualifyVisiblePosts } from "./postEligibility";
import { queryCatalog, retryCatalog, startCatalog, useCatalogStatus } from "./search/catalog";
import { useTvSource } from "./TvProvider";
import "./search/search.css";

const KEYS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("");
type Results = { identity: string; items: TvContent[]; offset: number; hasMore: boolean; total: number; retryable: number; loading: boolean; error: string };
const initial = (identity: string): Results => ({ identity, items: [], offset: 0, hasMore: false, total: 0, retryable: 0, loading: false, error: "" });

function formatError(cause: unknown): string {
  const raw = (cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "").trim();
  const cleaned = raw.replace(/^Error:\s*/i, "").trim();
  return cleaned ? trDynamic(cleaned) : tr("common.failedToLoadPleaseRetry");
}

export default memo(function SearchPage({ source, paused, allowVideos = true, allowPosts = true, onOpen }: {
  source: string; paused: boolean; allowVideos?: boolean; allowPosts?: boolean; onOpen: (content: TvContent) => void;
}) {
  useLocale();
  const { activeSource, sourceState } = useTvSource();
  const canSearch = sourceState === "unsupported" || Boolean(activeSource?.capabilities.search);
  const searchOnly = !allowVideos && !allowPosts && canSearch;
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const preferences = useContentPreferences();
  const status = useCatalogStatus(source);
  const identity = `${source}|${term}|${preferences.revision}`;
  const [results, setResults] = useState<Results>(() => initial(identity));
  const state = useRef(results); state.current = results;
  const context = useRef({ identity, source, paused, searchOnly, preferences: preferences.preferences });
  context.current = { identity, source, paused, searchOnly, preferences: preferences.preferences };
  const sequence = useRef(0);
  const busy = useRef(false);
  const loadedCount = useRef(-1);

  useEffect(() => {
    if (source) startCatalog(source, { videos: allowVideos, posts: allowPosts, search: canSearch });
  }, [source, allowVideos, allowPosts, canSearch]);

  useEffect(() => {
    const timer = setTimeout(() => setTerm(query), 220);
    return () => clearTimeout(timer);
  }, [query]);

  const load = useCallback(async (append = false, retry = false) => {
    if (busy.current || !source || paused) return;
    if (context.current.searchOnly && !term.trim()) {
      setResults(initial(identity));
      return;
    }
    const token = ++sequence.current;
    const key = identity;
    const current = () => token === sequence.current && context.current.identity === key && !context.current.paused;
    const allowed = (content: TvContent) => !blockReason(content.tags, context.current.preferences);
    busy.current = true;
    const previous = append && state.current.identity === key ? state.current : initial(key);
    const retained = state.current.identity === key ? state.current : initial(key);
    setResults({ ...retained, loading: true, error: "" });
    let offset = previous.offset, found = [...previous.items], retryable = previous.retryable, hasMore = false, total = previous.total;
    try {
      // One current page plus at most two extra pages. The next step is explicit.
      for (let extra = 0; extra <= 2; extra++) {
        const page = await queryCatalog(source, term, offset, context.current.preferences);
        if (!current()) return;
        const eligible = await qualifyVisiblePosts(page.items, { source, isCurrent: current, allowed }, retry);
        if (!current()) return;
        const playable = new Set(eligible.items.map(contentKey));
        const seen = new Set(found.map(contentKey));
        found = [
          ...found,
          ...page.items.filter(item => allowed(item) && (item.kind === "video" || playable.has(contentKey(item))) && !seen.has(contentKey(item))),
        ];
        retryable += eligible.retryable;
        offset = page.nextOffset; hasMore = page.hasMore; total = page.total;
        if (found.length >= previous.items.length + 20 || !hasMore) break;
        if (context.current.searchOnly && found.length > previous.items.length) break;
      }
      if (current()) setResults({ identity: key, items: found, offset, hasMore, total, retryable, loading: false, error: "" });
    } catch (error) {
      if (current()) setResults({ ...retained, loading: false, error: formatError(error) });
    } finally { if (token === sequence.current) busy.current = false; }
  }, [source, paused, identity, term]);

  useEffect(() => {
    sequence.current++; busy.current = false;
    if (paused) {
      setResults(previous => previous.loading ? { ...previous, loading: false } : previous);
      return;
    }
    if (state.current.identity !== identity) setResults(initial(identity));
    loadedCount.current = status.count;
    void load();
    return () => { sequence.current++; busy.current = false; };
  }, [load]);

  useEffect(() => {
    if (searchOnly || !status.initialized || busy.current || loadedCount.current === status.count) return;
    loadedCount.current = status.count;
    // Metadata updates only replace results; they never move the keyboard focus.
    void load();
  }, [searchOnly, status.count, status.initialized, results.loading, load]);

  const visible = results.identity === identity ? results : initial(identity);
  const visibleItems = visible.items.filter(item => !preferences.blockReason(item.tags));
  const showLoadActions = visible.hasMore || visible.retryable > 0 || Boolean(visible.error);

  return (
    <section className="tv-search" aria-label={tr("tv.initialsSearch")}>
      <header className="tv-search-head">
        <h1>{tr("common.search")}</h1>
        {!searchOnly && status.error ? (
          <div className="tv-search-sync-error" role="alert" data-tv-region="search-catalog-actions">
            <span className="tv-search-sync-badge is-error">{tr("tv.syncStopped", trDynamic(status.error))}</span>
            <button
              data-tv-focus="search:retry-catalog"
              type="button"
              onClick={() => void retryCatalog(source, false, { videos: allowVideos, posts: allowPosts, search: canSearch })}
            >
              {tr("tv.retrySync")}
            </button>
          </div>
        ) : !searchOnly && !status.complete ? (
          <span className="tv-search-sync-badge" role="status">
            {tr("tv.catalogIndexingSimple", status.count)}
          </span>
        ) : null}
      </header>
      <div className="tv-search-layout">
        <div className="tv-search-input">
          <output className="tv-search-query" aria-live="polite" aria-label={tr("tv.currentSearch")}>
            {query || tr("tv.pickLettersToSearch")}
          </output>
          <p className="tv-search-hint">{tr("tv.pinyinHint")}</p>
          <div className="tv-search-keyboard" data-tv-region="search-keyboard" data-tv-columns="6">
            {KEYS.map(key => (
              <button
                key={key}
                data-tv-focus={`search:key:${key}`}
                type="button"
                onClick={() => setQuery(value => `${value}${key}`.slice(0, 48))}
              >
                {key}
              </button>
            ))}
          </div>
          <div className="tv-search-actions" data-tv-region="search-edit" data-tv-columns="2">
            <button data-tv-focus="search:delete" type="button" onClick={() => setQuery(value => value.slice(0, -1))}>
              {tr("common.delete")}
            </button>
            <button data-tv-focus="search:clear" type="button" onClick={() => setQuery("")}>
              {tr("common.clearShort")}
            </button>
          </div>
        </div>
        <div className="tv-search-results">
          {visible.error && <p role="alert">{visible.error}</p>}
          {visibleItems.length > 0 && (
            <div className="tv-search-grid" data-tv-region="search-results" data-tv-columns="3" aria-busy={visible.loading}>
              {visibleItems.map(item => {
                const key = contentKey(item);
                return (
                  <button
                    key={key}
                    type="button"
                    className={`tv-card ${item.kind === "post" ? "tv-card-wide" : ""}`}
                    data-tv-focus={`search:${key}`}
                    aria-label={item.title}
                    onClick={() => onOpen(item)}
                  >
                    <div className="tv-card-art">
                      <TvCoverImg
                        src={item.cover}
                        fallbacks={item.coverFallbacks}
                        loading="lazy"
                        adaptive={item.kind !== "post"}
                        fallback={<span className="tv-neutral">{tr("tv.noCover")}</span>}
                      />
                      {!!item.score && <span className="tv-score">{item.score.toFixed(1)}</span>}
                    </div>
                    <strong>{item.title}</strong>
                    <small>
                      {item.kind === "post"
                        ? tr("common.posts")
                        : item.episodeCount
                          ? tr("tv.eps", item.episodeCount)
                          : tr("tv.viewDetails")}
                    </small>
                  </button>
                );
              })}
            </div>
          )}
          {visible.loading && <p className="tv-status" role="status">{tr("tv.searchingAndVerifyingVideos")}</p>}
          {!visible.loading && !visibleItems.length && !visible.error && (
            <p className="tv-status">
              {searchOnly
                ? (term.trim() ? tr("tv.noMatchingTitlesInTheIndexed") : tr("tv.pickLettersToSearch"))
                : status.error
                  ? tr("tv.catalogSyncFailed")
                  : status.complete
                    ? tr("tv.noMatchingTitlesInTheIndexed")
                    : tr("tv.noMatchesYetCatalogSyncIs")}
            </p>
          )}
          {visible.retryable > 0 && <p className="tv-status">{tr("tv.itemsCouldNotBeVerifiedRetry", visible.retryable)}</p>}
          {showLoadActions && (
            <div className="tv-search-actions" data-tv-region="search-load" data-tv-columns="2">
              {visible.hasMore && (
                <button
                  data-tv-focus="search:load-more"
                  disabled={visible.loading}
                  type="button"
                  onClick={() => void load(true)}
                >
                  {tr("feed.loadMore")}
                </button>
              )}
              {(visible.retryable > 0 || visible.error) && (
                <button
                  data-tv-focus="search:retry-results"
                  disabled={visible.loading}
                  type="button"
                  onClick={() => void load(false, true)}
                >
                  {tr("tv.retryResults")}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
});
