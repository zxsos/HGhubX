import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, type InstalledSourceSummary, type SourceStateSnapshot, type TvSyncEnvelope } from "../shared/api/api";
import { tr, trDynamic } from "../shared/i18n";
import { setStrictSecurity as setStrictSecurityMode } from "../shared/lib/securityMode";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { autoLineEnabled, initAutoLine } from "../shared/network/autoLine";
import {
  clearHistory as clearLocalHistory,
  initializeLibrary,
  listLibrary,
  saveProgress,
  setFavorite,
  setLibrarySource,
  subscribeLibrary,
  type LibraryChange,
} from "./library";
import { contentKey, type TvContent, type TvLibraryEntry, type TvProgress } from "./model";
import { failureMessage } from "./player/content";
import { usePlaybackPreferences } from "./preferences";
import { runSilentSourceUpdate } from "../shared/model/sourceAutoUpdate";
import { setCatalogSource } from "./search/catalog";
import { applyTvSyncEnvelope } from "./tvSync";

const TRANSIENT_ERROR_MS = 6000;
const LINE_RETRY_DELAYS_MS = [800, 2000, 5000] as const;
const PEER_SNAPSHOT_DEBOUNCE_MS = 250;
const PEER_SNAPSHOT_THROTTLE_MS = 30_000;

function formatTvError(err: unknown, fallback = tr("common.loadFailed")): string {
  const raw = failureMessage(err, fallback).replace(/^\s*Error:\s*/i, "").trim();
  return raw ? trDynamic(raw) : fallback;
}

function compareLibraryEntries(a: TvLibraryEntry, b: TvLibraryEntry): number {
  return (b.progress?.updatedAt ?? 0) - (a.progress?.updatedAt ?? 0) || a.key.localeCompare(b.key);
}

function patchLibraryEntry(current: TvLibraryEntry[], entry: TvLibraryEntry): TvLibraryEntry[] {
  const keep = entry.favorite || Boolean(entry.progress);
  const index = current.findIndex((item) => item.key === entry.key);
  if (!keep) {
    if (index < 0) return current;
    const next = current.slice();
    next.splice(index, 1);
    return next;
  }
  if (index === 0) {
    const second = current[1];
    if (!second || compareLibraryEntries(entry, second) <= 0) {
      const next = current.slice();
      next[0] = entry;
      return next;
    }
  }
  const next = index >= 0 ? current.slice() : [...current, entry];
  if (index >= 0) next[index] = entry;
  next.sort(compareLibraryEntries);
  return next;
}

export type TvSourceState = {
  source: string;
  sourceKey: string;
  sourceState: SourceStateSnapshot | null | "unsupported";
  activeSource: InstalledSourceSummary | null;
  strictSecurity: boolean;
  ready: boolean;
  error: string;
  syncNotice: string;
};

export type TvActionsState = {
  refreshSourceState: () => void;
  setStrictSecurity: (strict: boolean) => Promise<boolean>;
  retry: () => void;
  retryLineState: () => void;
  reload: () => Promise<void>;
  toggleFavorite: (content: TvContent) => Promise<void>;
  progress: (value: TvProgress, options?: { flushPeer?: boolean }) => Promise<void>;
  flushPeerSnapshot: () => void;
  clearHistory: () => Promise<void>;
};

type TvState = TvSourceState & TvActionsState & { library: TvLibraryEntry[] };

type TvLibraryStore = {
  getSnapshot: () => TvLibraryEntry[];
  subscribe: (listener: () => void) => () => void;
};

const TvSourceContext = createContext<TvSourceState | null>(null);
const TvActionsContext = createContext<TvActionsState | null>(null);
const TvLibraryContext = createContext<TvLibraryStore | null>(null);

export function TvProvider({ children }: { children: ReactNode }) {
  const [lineBase, setLineBase] = useState("");
  const [lineLoaded, setLineLoaded] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const [sourceState, setSourceState] = useState<SourceStateSnapshot | null | "unsupported">(null);
  const [sourceStateSynced, setSourceStateSynced] = useState(false);
  const [strictSecurity, setStrictSecurityState] = useState(true);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [syncNotice, setSyncNotice] = useState("");
  const [retryId, setRetry] = useState(0);

  const prefs = useContentPreferences();
  const playback = usePlaybackPreferences();

  const alive = useRef(false);
  const libraryRef = useRef<TvLibraryEntry[]>([]);
  const libraryListenersRef = useRef(new Set<() => void>());
  const libraryStore = useMemo<TvLibraryStore>(() => ({
    getSnapshot: () => libraryRef.current,
    subscribe: (listener) => {
      libraryListenersRef.current.add(listener);
      return () => { libraryListenersRef.current.delete(listener); };
    },
  }), []);
  const commitLibrary = useCallback((next: TvLibraryEntry[]) => {
    if (libraryRef.current === next) return;
    libraryRef.current = next;
    libraryListenersRef.current.forEach((listener) => listener());
  }, []);

  const readyRef = useRef(ready);
  readyRef.current = ready;
  const lineBaseRef = useRef(lineBase);
  lineBaseRef.current = lineBase;
  const lineLoadedRef = useRef(lineLoaded);
  lineLoadedRef.current = lineLoaded;
  const prefsRef = useRef(prefs.preferences);
  prefsRef.current = prefs.preferences;
  const playbackQualityRef = useRef(playback.quality);
  playbackQualityRef.current = playback.quality;

  const sourceGeneration = useRef(0);
  const sourceStateGeneration = useRef(0);
  const reloadGeneration = useRef(0);
  const prevLibrarySourceRef = useRef<string | null | undefined>(undefined);
  const currentLibrarySourceRef = useRef<string | null>(null);
  const pendingFavorites = useRef(new Set<string>());
  const lastSyncIdRef = useRef(0);
  const noticeTimerRef = useRef(0);
  const errorTimerRef = useRef(0);
  const lineRetryTimerRef = useRef(0);
  const peerTimerRef = useRef(0);
  const peerTimerModeRef = useRef<"none" | "throttled" | "immediate">("none");
  const lastPeerSnapshotAtRef = useRef(0);
  const peerDirtyRef = useRef(false);
  const pendingImmediatePeerFlushCountRef = useRef(0);

  const clearError = useCallback(() => {
    window.clearTimeout(errorTimerRef.current);
    errorTimerRef.current = 0;
    setError("");
  }, []);

  const reportError = useCallback((err: unknown, persistent = false) => {
    window.clearTimeout(errorTimerRef.current);
    errorTimerRef.current = 0;
    const message = formatTvError(err);
    setError(message);
    if (!persistent) {
      errorTimerRef.current = window.setTimeout(() => {
        errorTimerRef.current = 0;
        if (alive.current) setError("");
      }, TRANSIENT_ERROR_MS);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      window.clearTimeout(noticeTimerRef.current);
      window.clearTimeout(errorTimerRef.current);
      window.clearTimeout(lineRetryTimerRef.current);
      window.clearTimeout(peerTimerRef.current);
    };
  }, []);

  const refreshSourceState = useCallback(() => {
    const req = ++sourceStateGeneration.current;
    setSourceStateSynced(false);
    void api.sourceState()
      .then((snap) => {
        if (!alive.current || req !== sourceStateGeneration.current) return;
        setSourceState(snap && typeof snap === "object" && Array.isArray(snap.sources) ? snap : "unsupported");
        setSourceStateSynced(true);
      })
      .catch(() => {
        if (!alive.current || req !== sourceStateGeneration.current) return;
        setSourceState("unsupported");
        setSourceStateSynced(true);
      });
  }, []);

  const activeSource: InstalledSourceSummary | null =
    sourceState && sourceState !== "unsupported"
      ? (sourceState.sources.find((s) => s.active) ??
         (sourceState.activeSourceId ? sourceState.sources.find((s) => s.id === sourceState.activeSourceId) ?? null : null))
      : null;

  const effectiveSource =
    lineLoaded && sourceState !== null && sourceStateSynced
      ? (lineBase || (activeSource ? `source://${activeSource.id}` : sourceState === "unsupported" ? "unsupported" : ""))
      : "";
  const sourceKey = effectiveSource ? `${effectiveSource}@${activeSource?.id ?? ""}@${epoch}` : "";

  const pushPeerSnapshotNow = useCallback(() => {
    window.clearTimeout(peerTimerRef.current);
    peerTimerRef.current = 0;
    peerTimerModeRef.current = "none";
    if (!readyRef.current) return;
    peerDirtyRef.current = false;
    lastPeerSnapshotAtRef.current = Date.now();
    const favs: number[] = [];
    const postFavs: number[] = [];
    const history: { id: number; ep: number; t: number; dur: number; at: number }[] = [];
    for (const item of libraryRef.current) {
      if (item.favorite) {
        if (item.content.kind === "video") favs.push(item.content.id);
        else postFavs.push(item.content.id);
      }
      if (item.progress && item.content.kind === "video") {
        history.push({
          id: item.content.id,
          ep: Math.max(1, Number(item.progress.part) || 1),
          t: item.progress.seconds,
          dur: item.progress.duration,
          at: item.progress.updatedAt,
        });
      }
    }
    const cp = prefsRef.current;
    void api.tvPeerUpdateSnapshot({
      favs,
      postFavs,
      history,
      contentPreferences: {
        blockedTags: cp.blockedTags,
        pinnedTags: cp.pinnedTags,
        paused: cp.paused,
        hideUntagged: cp.hideUntagged,
      },
      preferHevc: playbackQualityRef.current === "hevc",
      autoLine: autoLineEnabled(),
      lineBase: lineBaseRef.current || null,
    }).catch(() => {});
  }, []);

  const schedulePeerSnapshot = useCallback((throttled: boolean) => {
    if (!readyRef.current) return;
    peerDirtyRef.current = true;
    if (!throttled) {
      window.clearTimeout(peerTimerRef.current);
      peerTimerModeRef.current = "immediate";
      peerTimerRef.current = window.setTimeout(pushPeerSnapshotNow, PEER_SNAPSHOT_DEBOUNCE_MS);
      return;
    }
    if (peerTimerModeRef.current === "immediate") return;
    const elapsed = Date.now() - lastPeerSnapshotAtRef.current;
    if (elapsed >= PEER_SNAPSHOT_THROTTLE_MS) {
      window.clearTimeout(peerTimerRef.current);
      peerTimerModeRef.current = "immediate";
      peerTimerRef.current = window.setTimeout(pushPeerSnapshotNow, PEER_SNAPSHOT_DEBOUNCE_MS);
      return;
    }
    if (peerTimerRef.current) return;
    peerTimerModeRef.current = "throttled";
    peerTimerRef.current = window.setTimeout(
      pushPeerSnapshotNow,
      Math.max(PEER_SNAPSHOT_DEBOUNCE_MS, PEER_SNAPSHOT_THROTTLE_MS - elapsed),
    );
  }, [pushPeerSnapshotNow]);

  const reload = useCallback(async () => {
    const generation = ++reloadGeneration.current;
    const items = await listLibrary();
    if (alive.current && generation === reloadGeneration.current) {
      commitLibrary(items);
      schedulePeerSnapshot(false);
      if (readyRef.current) clearError();
    }
  }, [clearError, commitLibrary, schedulePeerSnapshot]);

  const loadLineState = useCallback((resetSource: boolean) => {
    window.clearTimeout(lineRetryTimerRef.current);
    lineRetryTimerRef.current = 0;
    const current = ++sourceGeneration.current;
    if (resetSource) {
      // Invalidate the old response eligibility before reading the actual source.
      setCatalogSource("");
      setLineBase("");
      setLineLoaded(false);
      setEpoch((e) => e + 1);
    }
    const attempt = (index: number) => {
      if (!alive.current || current !== sourceGeneration.current) return;
      void api.lineState().then((state) => {
        if (!alive.current || current !== sourceGeneration.current) return;
        window.clearTimeout(lineRetryTimerRef.current);
        lineRetryTimerRef.current = 0;
        setLineBase(state.base);
        setLineLoaded(true);
        clearError();
      }).catch((e) => {
        if (!alive.current || current !== sourceGeneration.current) return;
        reportError(e, false);
        if (index < LINE_RETRY_DELAYS_MS.length) {
          lineRetryTimerRef.current = window.setTimeout(() => {
            attempt(index + 1);
          }, LINE_RETRY_DELAYS_MS[index]);
        }
      });
    };
    attempt(0);
  }, [clearError, reportError]);

  const retryLineState = useCallback(() => {
    loadLineState(false);
  }, [loadLineState]);

  const setStrictSecurity = useCallback(async (strict: boolean) => {
    const applied = await api.securitySet(strict);
    const confirmed = typeof applied === "boolean" ? applied : strict;
    setStrictSecurityMode(confirmed);
    if (alive.current) {
      setStrictSecurityState(confirmed);
      clearError();
    }
    return confirmed;
  }, [clearError]);

  useEffect(() => {
    let disposed = false;
    void (async () => {
      try {
        clearError();
        const generation = sourceGeneration.current;
        const boot = await api.boot();
        if (disposed) return;
        const strict = boot.strict_security !== false;
        setStrictSecurityState(strict);
        setStrictSecurityMode(strict);
        await initializeLibrary(boot.pending_migration_identity);
        if (disposed) return;
        await reload();
        if (disposed) return;
        if (generation === sourceGeneration.current) {
          setLineBase(boot.base);
          setLineLoaded(true);
        }
        setReady(true);
        clearError();
      } catch (err) {
        if (!disposed) reportError(err, true);
      }
    })();
    return () => {
      disposed = true;
      reloadGeneration.current++;
      window.clearTimeout(noticeTimerRef.current);
    };
  }, [retryId, reload, clearError, reportError]);

  useEffect(() => {
    refreshSourceState();
    const onSource = () => refreshSourceState();
    window.addEventListener("hg:source-changed", onSource);
    window.addEventListener("hg:line-changed", onSource);
    return () => {
      sourceStateGeneration.current++;
      window.removeEventListener("hg:source-changed", onSource);
      window.removeEventListener("hg:line-changed", onSource);
    };
  }, [refreshSourceState]);

  const sourceStateRef = useRef(sourceState);
  sourceStateRef.current = sourceState;
  const tvSourceReady = ready && sourceState !== null && sourceState !== "unsupported";

  useEffect(() => {
    if (!tvSourceReady) return;
    const timer = window.setTimeout(() => {
      void runSilentSourceUpdate(sourceStateRef.current, { force: true });
    }, 800);
    return () => window.clearTimeout(timer);
  }, [tvSourceReady]);

  useEffect(() => {
    if (!ready) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void runSilentSourceUpdate(sourceStateRef.current);
        if (!lineLoadedRef.current) retryLineState();
      }
    };
    const onOnline = () => {
      if (!lineLoadedRef.current) retryLineState();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [ready, retryLineState]);

  useEffect(() => {
    setCatalogSource(effectiveSource);
  }, [effectiveSource]);

  useEffect(() => {
    if (!ready || !sourceStateSynced) return;
    const nextSourceId = activeSource?.id?.trim() || null;
    const switched = prevLibrarySourceRef.current !== undefined && prevLibrarySourceRef.current !== nextSourceId;
    prevLibrarySourceRef.current = nextSourceId;
    currentLibrarySourceRef.current = nextSourceId;
    setLibrarySource(nextSourceId);
    if (switched) commitLibrary([]);
    void reload().catch((e) => {
      if (!alive.current) return;
      if (switched) commitLibrary([]);
      reportError(e, false);
    });
  }, [ready, sourceStateSynced, activeSource?.id, commitLibrary, reload, reportError]);

  useEffect(() => {
    if (ready && effectiveSource && (sourceState === "unsupported" || activeSource?.capabilities.lines)) {
      initAutoLine();
    }
  }, [ready, effectiveSource, sourceState, activeSource?.capabilities.lines]);

  useEffect(() => subscribeLibrary((change: LibraryChange) => {
    if (change.kind === "upsert") {
      if (change.sourceId !== currentLibrarySourceRef.current) return;
      const next = patchLibraryEntry(libraryRef.current, change.entry);
      if (next !== libraryRef.current) {
        commitLibrary(next);
        const throttled = change.reason === "progress" && pendingImmediatePeerFlushCountRef.current === 0;
        schedulePeerSnapshot(throttled);
      }
      return;
    }
    void reload().catch((e) => { if (alive.current) reportError(e, false); });
  }), [commitLibrary, reload, reportError, schedulePeerSnapshot]);

  useEffect(() => {
    const changed = () => loadLineState(true);
    window.addEventListener("hg:line-changed", changed);
    window.addEventListener("hg:proxy-changed", changed);
    window.addEventListener("hg:source-changed", changed);
    return () => {
      sourceGeneration.current++;
      window.clearTimeout(lineRetryTimerRef.current);
      lineRetryTimerRef.current = 0;
      window.removeEventListener("hg:line-changed", changed);
      window.removeEventListener("hg:proxy-changed", changed);
      window.removeEventListener("hg:source-changed", changed);
    };
  }, [loadLineState]);

  // Global always-on TV peer daemon + incoming bidirectional sync listener
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const handleSync = async (env: TvSyncEnvelope) => {
      if (disposed || !env || env.syncId <= lastSyncIdRef.current) return;
      lastSyncIdRef.current = env.syncId;
      try {
        const summary = await applyTvSyncEnvelope(env);
        if (disposed) return;
        await reload();
        if (disposed) return;
        clearError();
        window.dispatchEvent(new Event("hg:line-changed"));
        window.dispatchEvent(new Event("hg:source-changed"));
        window.dispatchEvent(new CustomEvent("hg:tv-sync-applied", { detail: { env, summary } }));
        const msg = env.peerName ? `${env.peerName} · ${summary}` : summary;
        setSyncNotice(msg);
        window.clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = window.setTimeout(() => {
          if (!disposed) setSyncNotice("");
        }, 4200);
      } catch (e) {
        if (!disposed) reportError(e, false);
      }
    };

    void api.tvPeerStart("HGhubX TV").catch(() => {});
    void api.sourceLanPushStatus().then((st) => {
      if (!disposed && st.lastSync && st.lastSync.syncId > lastSyncIdRef.current) {
        void handleSync(st.lastSync);
      }
    }).catch(() => {});

    void listen<TvSyncEnvelope>("hg:tv-sync-pushed", (e) => {
      if (e.payload) void handleSync(e.payload);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [ready, reload, clearError, reportError]);

  // Keep Rust's in-memory TV snapshot up to date so any paired phone can pull TV state anytime.
  useEffect(() => {
    if (!ready) return;
    schedulePeerSnapshot(false);
  }, [ready, lineBase, prefs.preferences, playback.quality, schedulePeerSnapshot]);

  useEffect(() => {
    if (!ready) return;
    const flushIfDirty = () => {
      if (peerDirtyRef.current) pushPeerSnapshotNow();
    };
    const onVisibility = () => {
      if (document.hidden) flushIfDirty();
    };
    window.addEventListener("pagehide", flushIfDirty);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushIfDirty);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ready, pushPeerSnapshotNow]);

  // DetailPage and PlayerPage surface favorite/progress failures locally; avoid duplicating into global tv.error.
  const toggleFavorite = useCallback(async (content: TvContent) => {
    const key = contentKey(content);
    if (pendingFavorites.current.has(key)) return;
    pendingFavorites.current.add(key);
    try {
      const entry = libraryRef.current.find((item) => item.key === key);
      await setFavorite(content, !entry?.favorite);
    } finally {
      pendingFavorites.current.delete(key);
    }
  }, []);

  const progress = useCallback(async (value: TvProgress, options?: { flushPeer?: boolean }) => {
    const immediate = Boolean(options?.flushPeer);
    if (immediate) pendingImmediatePeerFlushCountRef.current++;
    try {
      await saveProgress(value.content, value);
    } finally {
      if (immediate) pendingImmediatePeerFlushCountRef.current = Math.max(0, pendingImmediatePeerFlushCountRef.current - 1);
    }
    if (immediate) pushPeerSnapshotNow();
  }, [pushPeerSnapshotNow]);

  const clearHistory = useCallback(async () => {
    await clearLocalHistory();
    clearError();
  }, [clearError]);

  const retry = useCallback(() => {
    if (readyRef.current && !lineLoadedRef.current) {
      retryLineState();
      return;
    }
    setRetry((r) => r + 1);
  }, [retryLineState]);

  const sourceValue = useMemo<TvSourceState>(() => ({
    source: effectiveSource,
    sourceKey,
    sourceState,
    activeSource,
    strictSecurity,
    ready,
    error,
    syncNotice,
  }), [
    effectiveSource,
    sourceKey,
    sourceState,
    activeSource,
    strictSecurity,
    ready,
    error,
    syncNotice,
  ]);

  const actionsValue = useMemo<TvActionsState>(() => ({
    refreshSourceState,
    setStrictSecurity,
    retry,
    retryLineState,
    reload,
    toggleFavorite,
    progress,
    flushPeerSnapshot: pushPeerSnapshotNow,
    clearHistory,
  }), [
    refreshSourceState,
    setStrictSecurity,
    retry,
    retryLineState,
    reload,
    toggleFavorite,
    progress,
    pushPeerSnapshotNow,
    clearHistory,
  ]);

  return (
    <TvSourceContext.Provider value={sourceValue}>
      <TvActionsContext.Provider value={actionsValue}>
        <TvLibraryContext.Provider value={libraryStore}>
          {children}
        </TvLibraryContext.Provider>
      </TvActionsContext.Provider>
    </TvSourceContext.Provider>
  );
}

export function useTvSource(): TvSourceState {
  const value = useContext(TvSourceContext);
  if (!value) throw new Error("TvProvider missing");
  return value;
}

export function useTvActions(): TvActionsState {
  const value = useContext(TvActionsContext);
  if (!value) throw new Error("TvProvider missing");
  return value;
}

export function useTvLibrary(active = true): TvLibraryEntry[] {
  const store = useContext(TvLibraryContext);
  if (!store) throw new Error("TvProvider missing");
  const frozenRef = useRef<TvLibraryEntry[] | null>(null);
  const subscribe = useCallback((listener: () => void) => {
    if (!active) return () => {};
    return store.subscribe(listener);
  }, [store, active]);
  const getSnapshot = useCallback(() => {
    if (active || frozenRef.current === null) {
      frozenRef.current = store.getSnapshot();
    }
    return frozenRef.current;
  }, [store, active]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useTvFavorite(key: string | null): boolean {
  const store = useContext(TvLibraryContext);
  if (!store) throw new Error("TvProvider missing");
  const getSnapshot = useCallback(() => {
    if (!key) return false;
    return Boolean(store.getSnapshot().find((item) => item.key === key)?.favorite);
  }, [store, key]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export function useTvLibraryEntry(key: string | null): TvLibraryEntry | undefined {
  const store = useContext(TvLibraryContext);
  if (!store) throw new Error("TvProvider missing");
  const getSnapshot = useCallback(() => {
    if (!key) return undefined;
    return store.getSnapshot().find((item) => item.key === key);
  }, [store, key]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export function useTv(): TvState {
  const source = useTvSource();
  const actions = useTvActions();
  const library = useTvLibrary(true);
  return useMemo(() => ({ ...source, ...actions, library }), [source, actions, library]);
}
