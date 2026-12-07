import { Button } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, cover, isMobile, logLine } from "../../shared/api/api";
import type { Detail, Episode, PlayInfo, Post } from "../../shared/api/types";
import { useAccount, useNavigationActions, usePlaybackAudio, usePlaybackChrome, usePreferences, useSourceState, useStickyToast, useToast } from "../../shared/model/store";
import { Img, registerRotatedToastHost } from "../../shared/ui/ui";
import { registerOverlayBack } from "../../shared/lib/back";
import { PlaybackLock, VideoSurface, createPlaybackClock, preloadHls, useMediaSession, type VideoHandle } from "../playback";
import { useNextEpisodePreheat } from "../playback/nextEpisodePreheat";
import { useNextEpisodeUrlPrefetch, useNextVideoPrefetch } from "./useNextEpisodePrefetch";
import { computeFeedWindow, useFeedMediaCache } from "./feedCache";
import { tracePlayback } from "../../shared/diagnostics/playbackDiagnostics";
import { useContentPreferences } from "../../shared/model/contentPreferences";
import { PreferenceStorageNotice } from "../../shared/ui/PreferenceStorageNotice";
import MobileHoldGuide from "./MobileHoldGuide";
import { useFsIdle, useHomeNavIdle } from "./fsIdle";
import { useMobileHoldGuide } from "./useMobileHoldGuide";
import { useFeedDetails } from "./useFeedDetails";
import { useFeedEpisodeState, useFeedResume, useFeedResumeToast } from "./useFeedResume";
import { useFeedViewport, type FeedPanel, type PinchState } from "./useFeedViewport";
import { useFeedTouchGestures } from "./useFeedTouchGestures";
import { useFeedActions, type FeedMeta } from "./useFeedActions";
import { useFeedKeyboard } from "./useFeedKeyboard";
import FeedItemChrome from "./FeedItemChrome";
import { FeedMobileTopTools, FeedPlayerShellChrome } from "./FeedPlayerShellChrome";
import { tr } from "../../shared/i18n";

const InplaceSearch = lazy(() => import("../search/InplaceSearch").then((m) => ({ default: m.InplaceSearch })));
const TagBlockMenu = lazy(() => import("../../shared/ui/TagBlockMenu").then((m) => ({ default: m.TagBlockMenu })));
const KeyboardShortcutsModal = lazy(() => import("./KeyboardShortcutsModal"));

type Props = {
  videoIds: number[];
  startIndex?: number;
  title?: string;
  mode: "home" | "context";
  kind?: "video" | "post";
  active: boolean;
  bottomInset: number;
  onBack?: () => void;
  onNearEnd?: () => void;
  onBlocked?: (id: number) => void;
  /** 从观看记录续播：起始集数与秒数 */
  startEp?: number;
  startTime?: number;
};

export default function Feed({
  videoIds, startIndex = 0, title = "", mode, kind = "video", active, bottomInset,
  onBack, onNearEnd, onBlocked, startEp, startTime,
}: Props) {
  const { isLiked, isFav, setLiked, setCollected, setFollowing, toggleFollowLocal, actionPending, accountScope, addHistory, user, history, follows } = useAccount();
  const { muted, setMuted, volume, setVolume } = usePlaybackAudio();
  const { theater, setTheater, fs: storeFs, setFs, clean, setClean, setLocked } = usePlaybackChrome();
  const { lineEpoch, capabilities, activeSource } = useSourceState();
  const { push } = useNavigationActions();
  const prefs = usePreferences();
  const { swipeEp, setSwipeEp, preferHevc, setPreferHevc, ambientGlow } = prefs;
  const toast = useToast();
  const isDesktop = !isMobile;
  const holdGuide = useMobileHoldGuide();
  const contentPreferences = useContentPreferences();
  const { preferences, revision, blockReason } = contentPreferences;
  const filtering = !preferences.paused && (preferences.blockedTags.length > 0 || preferences.hideUntagged);
  const [tagMenu, setTagMenu] = useState(false);
  const [searching, setSearching] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const tagMenuMounted = useRef(false);
  const shortcutsMounted = useRef(false);
  if (tagMenu) tagMenuMounted.current = true;
  if (shortcutsOpen) shortcutsMounted.current = true;
  const [tagSelection, setTagSelection] = useState<string[]>([]);
  const [originEpoch, setOriginEpoch] = useState(0);
  const preferDirect = Boolean(capabilities.playback.mp4 && !capabilities.playback.hls);
  useEffect(() => {
    if (active && !preferDirect) preloadHls();
  }, [active, preferDirect]);
  const playRequests = useRef(new Map<string, Promise<PlayInfo>>());
  const requestPlay = useCallback((id: number, episode: number) => {
    const key = `${accountScope}:${lineEpoch}:${id}:${episode}`;
    let request = playRequests.current.get(key);
    if (!request) {
      request = api.play(id, episode).finally(() => {
        if (playRequests.current.get(key) === request) playRequests.current.delete(key);
      });
      playRequests.current.set(key, request);
      if (playRequests.current.size > 12) playRequests.current.delete(playRequests.current.keys().next().value!);
    }
    return request;
  }, [accountScope, lineEpoch]);

  const cacheIdsRef = useRef<number[]>(videoIds);
  const cacheIndexRef = useRef(startIndex);
  const activeCacheKeysRef = useRef({ tagKey: "", playKey: "", relatedKey: "" });
  const {
    checked, checkedRef, markChecked, tagErrors, tagErrorsRef, setTagError, clearTagError,
    playUrls, playUrlsRef, setPlayUrls, putPlayUrl, hasPlayUrl, hevcUrls, setHevcUrls, putHevcUrl,
    relatedByVideo, relatedByVideoRef, putRelated, pinnedIds,
  } = useFeedMediaCache(cacheIdsRef, cacheIndexRef, activeCacheKeysRef);

  const { details, putDetail, detailsRef, posts, putPost, postsRef, tagsByKey, requestDetail, effectiveVideoIds } = useFeedDetails({
    videoIds, mode, kind, accountScope, lineEpoch, originEpoch, filtering, revision,
    blockReason, checked, tagErrors,
  });

  const playerRootRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<VideoHandle>(null);
  const pinchRef = useRef<PinchState | null>(null);
  const zoomStageRef = useRef<HTMLDivElement>(null);
  const surfaceItemKeyRef = useRef("");

  const episodeState = useFeedEpisodeState(accountScope, videoIds[startIndex], startEp, startTime);
  const [playingKey, setPlayingKey] = useState("");
  const [proxyRetry, setProxyRetry] = useState(0);

  const playbackClock = useMemo(() => createPlaybackClock(), []);
  const [duration, setDuration] = useState(0);
  const [vsize, setVsize] = useState({ key: "", scope: "", w: 0, h: 0 });
  const [paused, setPaused] = useState(false);
  const [controlsLocked, setControlsLocked] = useState(false);
  const [rate, setRate] = useState(1);
  const [waiting, setWaiting] = useState(false);
  const [err, setErr] = useState("");
  const [panel, setPanel] = useState<FeedPanel>(null);
  const [seatedDetail, setSeatedDetail] = useState(false);

  const fs = active && storeFs;

  const [barScrubbing, setBarScrubbing] = useState(false);
  const [desktopScrubbing, setDesktopScrubbing] = useState(false);
  const { idle, setIdle, wake, arm, phase, fadeOpacity, stageProps } = useFsIdle(isDesktop, fs, prefs.fsIdleSecs, prefs.idleControlsTransparency,
    playerRootRef, !active || paused || waiting || !duration || !!err || controlsLocked || barScrubbing || desktopScrubbing || !!panel || tagMenu || searching || shortcutsOpen);
  useHomeNavIdle(!isDesktop && mode === "home" && active && effectiveVideoIds.length > 0, phase, fadeOpacity, arm);
  const chromeIdle = idle || phase === "hidden" || controlsLocked;

  const isItemAllowed = useCallback((id: number | undefined) => {
    if (!filtering) return true;
    const key = `${accountScope}:${lineEpoch}:${kind}:${id}`;
    if (!checked[key] && !(key in tagsByKey)) return false;
    const tags = key in tagsByKey ? tagsByKey[key] : (id !== undefined ? (kind === "post" ? posts[id]?.tags : details[id]?.tags) : undefined);
    return !blockReason(tags);
  }, [filtering, accountScope, lineEpoch, kind, checked, tagsByKey, posts, details, blockReason]);

  const {
    idsRef, index, renderIndex, fullscreen, vpLandscape, duo, orientTransition, portraitFit, setPortraitFit,
    onScroll, go, dragFeed, settleDrag, stepDir, canStep, desktopNext, toggleFull, enterFs, exitFs, requestLandscapeOrientation,
  } = useFeedViewport({
    playerRootRef, boxRef, videoRef, pinchRef, videoIds, effectiveVideoIds, startIndex, mode, kind, active,
    isItemAllowed, isDesktop, fs, setFs, setClean, paused, wake, swipeEp, epMap: episodeState.epMap, setEpMap: episodeState.setEpMap,
    details, canSelectEpisodes: capabilities.detail.episodes, setPanel, onNearEnd, toast,
  });

  const curId = effectiveVideoIds[index];
  const nextVideoId = effectiveVideoIds[index + 1];
  const relatedKey = `${lineEpoch}:${curId}`;
  const related = relatedByVideo[relatedKey] || [];
  const detail = details[curId];
  const tagKey = `${accountScope}:${lineEpoch}:${kind}:${curId}`;
  const permissionKey = `${tagKey}:${revision}`;
  const currentTags = tagKey in tagsByKey ? tagsByKey[tagKey] : (kind === "post" ? posts[curId]?.tags : detail?.tags);
  const tagsReady = !!checked[tagKey] || tagKey in tagsByKey;
  const blocked = filtering && tagsReady ? blockReason(currentTags) : null;
  const allowed = !filtering || (tagsReady && !blocked);
  const closePanels = useCallback(() => { setPanel(null); setTagMenu(false); setShortcutsOpen(false); }, [setPanel]);
  const openPreferences = () => { closePanels(); push({ kind: "settings", section: "content" }); };
  const openTagMenu = (selected: string[] = []) => { setTagSelection(selected); setPanel(null); setTagMenu(true); };
  const openTag = (tag: string) => { closePanels(); push({ kind: "tag", tag, name: tag }); };
  const notifyLocked = useCallback(() => toast(tr("feed.tapButtonToUnlock"), "info", "playback-hint"), [toast]);
  const togglePlayback = useCallback(() => {
    if (capabilities.playback.hls || capabilities.playback.mp4) videoRef.current?.toggle();
  }, [capabilities.playback.hls, capabilities.playback.mp4]);

  const toggleSwipeEp = () => {
    const next = !swipeEp;
    setSwipeEp(next);
    toast(next ? tr("feed.verticalSwipeForEpisodesOn") : tr("feed.verticalSwipeForEpisodesOff"), "info", "playback-hint");
  };

  useEffect(() => { setTagMenu(false); setTagSelection([]); }, [curId, lineEpoch, accountScope]);
  useEffect(() => { if (!active) { setSearching(false); setShortcutsOpen(false); } }, [active]);
  useEffect(() => {
    setLocked(active && controlsLocked);
    return () => { if (active) setLocked(false); };
  }, [active, controlsLocked, setLocked]);
  useEffect(() => { if (blocked && mode === "home" && active) onBlocked?.(curId); }, [blocked, mode, active, curId, onBlocked]);
  useEffect(() => { if (!allowed) { setPanel(null); setTagMenu(false); } }, [allowed]);

  const actionContext = useRef({ accountScope, lineEpoch, id: curId, ep: 1, kind });
  const playGuard = useRef({ allowed, id: curId, permissionKey, playKey: "" });
  const { curEp, epMap, playKey, initialStart, isCurrentPlayback, recordPlayStart, onTimeTick, onDurationTick, pickEp, hasHistoryFor, resolvePrefetchEp } = useFeedResume({
    episodeState, kind, active, allowed, accountScope, history, addHistory,
    curId, detail, initialVideoId: videoIds[startIndex], startEp, permissionKey, duration, setDuration,
    videoRef, playbackClock, playGuard, actionContext, setPanel,
  });
  actionContext.current = { accountScope, lineEpoch, id: curId, ep: curEp, kind };
  playGuard.current = { allowed, id: curId, permissionKey, playKey };
  cacheIdsRef.current = effectiveVideoIds;
  cacheIndexRef.current = index;
  activeCacheKeysRef.current = { tagKey, playKey, relatedKey };
  const putBoundedDetail = useCallback((id: number, value: Detail) => putDetail(id, value, pinnedIds()), [putDetail, pinnedIds]);
  const putBoundedPost = useCallback((id: number, value: Post) => putPost(id, value, pinnedIds()), [putPost, pinnedIds]);

  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(wake, [playKey, fullscreen, wake]);

  const post = posts[curId];
  const mainUrl = kind === "post" ? (post?.video_url || "") : (playUrls[playKey] || "");
  const hevcUrl = kind === "post" ? "" : (hevcUrls[playKey] || "");
  const playUrl = preferHevc && hevcUrl ? hevcUrl : mainUrl;
  const measurementKey = JSON.stringify([accountScope, lineEpoch, permissionKey, playKey, playUrl]);
  // Same-series episode swaps keep the last confirmed series aspect ratio until the new
  // episode reports its own size so .fs-landscape and active toasts never drop to portrait.
  const videoSize = vsize.key === measurementKey || (vsize.scope === permissionKey && vsize.w > 0 && vsize.h > 0)
    ? vsize
    : { key: measurementKey, scope: permissionKey, w: 0, h: 0 };
  /* Keep playback hints in one slot ("playback-hint"), and in fullscreen wait when the
     current series has no confirmed aspect ratio yet so landscape rotation settles first. */
  const [pendingEpisodeToast, setPendingEpisodeToast] = useState<string | null>(null);
  const showEpisodeToast = useCallback((msg: string, immediate = false) => {
    if (immediate || isDesktop || !fs) { toast(msg, "info", "playback-hint"); return; }
    setPendingEpisodeToast(msg);
  }, [fs, isDesktop, toast]);
  useEffect(() => {
    if (!pendingEpisodeToast) return;
    if (err) { setPendingEpisodeToast(null); return; }
    if (!fs || isDesktop) {
      setPendingEpisodeToast(null);
      toast(pendingEpisodeToast, "info", "playback-hint");
      return;
    }
    if (videoSize.h <= 0 || videoSize.w <= 0) return;
    setPendingEpisodeToast(null);
    toast(pendingEpisodeToast, "info", "playback-hint");
  }, [err, fs, isDesktop, pendingEpisodeToast, toast, videoSize]);
  useFeedResumeToast(episodeState, { active, allowed, kind, curId, curEp, accountScope, playUrl, err, showEpisodeToast });
  // 等播放画面就绪再提示，启动动画/协议、加载失败和其他面板不叠加教程。
  const showHoldGuide = !isDesktop && !holdGuide.seen && active && allowed
    && !!playUrl && duration > 0 && !err && !panel && !tagMenu && !controlsLocked && !shortcutsOpen;

  useEffect(() => {
    const onProxyChanged = () => {
      setErr("");
      // Resolved media is retried in VideoSurface. Only an unresolved API call
      // needs another lookup, so a working stream keeps its episode and position.
      if (!playUrl) {
        if (active) setWaiting(true);
        setProxyRetry(value => value + 1);
      } else if (active) {
        setWaiting(true);
      }
    };
    const onLineChanged = () => {
      setOriginEpoch(value => value + 1);
      // Keep an actively playing, healthy stream uninterrupted while purging all
      // prefetched/inactive/errored URLs from the previous line.
      if (active && playingKey === playKey && !err && playUrl) {
        setPlayUrls(prev => (prev[playKey] ? { [playKey]: prev[playKey] } : {}));
        setHevcUrls(prev => (prev[playKey] ? { [playKey]: prev[playKey] } : {}));
        return;
      }
      setPlayUrls({});
      setHevcUrls({});
      setPlayingKey("");
      setErr("");
      if (active) setWaiting(true);
      setProxyRetry(value => value + 1);
    };
    window.addEventListener("hg:proxy-changed", onProxyChanged);
    window.addEventListener("hg:line-changed", onLineChanged);
    return () => {
      window.removeEventListener("hg:proxy-changed", onProxyChanged);
      window.removeEventListener("hg:line-changed", onLineChanged);
    };
  }, [active, playUrl, playingKey, playKey, err]);

  useEffect(() => { videoRef.current?.trace("page.active", { active, view: mode, video_id: curId, episode: curEp }); }, [active, mode, curId, curEp]);
  const episodes = detail?.episodes || [];

  /** 统一视图模型：视频与图文帖子共用同一套播放界面 */
  const meta: FeedMeta = kind === "post"
    ? {
        title: post?.title || "",
        cover: post?.cover || "", cover_fallbacks: post?.cover_fallbacks,
        desc: post?.content || post?.desc || "",
        author: post?.author?.name || "",
        authorId: post?.author?.id || -1,
        tags: post?.tags || [],
        score: 0,
        like: post?.counts?.like ?? 0,
        comment: Number(post?.counts?.comment) || Number(post?.comment_count) || 0,
        collect: post?.counts?.collect ?? 0,
        episodes: [] as Episode[],
      }
    : {
        title: detail?.title || "",
        cover: detail?.cover?.trim() || "", cover_fallbacks: detail?.cover_fallbacks,
        desc: detail?.description || "",
        author: detail?.author?.name || "",
        authorId: detail?.author?.id || -1,
        tags: detail?.tags || [],
        score: detail?.score || 0,
        like: detail?.counts?.like ?? 0,
        comment: Number(detail?.counts?.comment) || Number(detail?.comment_count) || 0,
        collect: detail?.counts?.collect ?? 0,
        episodes: detail?.episodes || [],
      };

  const posterUrl = cover(meta.cover, 900);
  const articleHtml = kind === "post" && !post?.video_url ? (post?.content || "") : "";

  /* 沉浸全屏 + 横屏视频 → 舞台旋转 90°，看起来就是横屏 */
  const rotated = !isDesktop && fs && videoSize.w > videoSize.h && videoSize.h > 0 && !vpLandscape;
  const landscapeVideo = videoSize.w > 0 && videoSize.h > 0 && videoSize.w > videoSize.h;
  useLayoutEffect(() => (rotated ? registerRotatedToastHost(playerRootRef.current) : undefined), [rotated, allowed, blocked, effectiveVideoIds.length]);

  const {
    liked, collected, likePending, collectPending, followPending, heartBurst,
    likeCount, collectCount, onLike, onFav, onFollow,
  } = useFeedActions({
    videoRef, mounted, actionContext, accountScope, lineEpoch,
    curId, curEp, kind, meta, detail, posts, user, follows,
    isLiked, isFav, setLiked, setCollected, setFollowing, toggleFollowLocal, actionPending, toast,
  });

  const {
    zoom, liveZoomRef, setZoom, holdSpeed, lockedRate, cue, unlockSpeed, lockControls,
    scrubbing, scrubPreview, barRef, onDown, onMove, onUp, onBarDown, onBarMove, onBarUp, chromeSwipeProps,
  } = useFeedTouchGestures({
    videoRef, pinchRef, zoomStageRef, playbackClock, isDesktop, active, controlsLocked, setControlsLocked, showHoldGuide, rate,
    rotated, fs, clean, setClean, idle, autoIdle: phase !== "visible", setIdle, arm, wake, swipeEp, kind, curId, epMap, setEpMap: episodeState.setEpMap,
    episodesLength: episodes.length, go, dragFeed, settleDrag, duration, playUrl, playKey, setPanel, setTagMenu, toast, episodeToast: showEpisodeToast,
    holdEnabled: !isDesktop && allowed && !panel && !tagMenu && !searching && orientTransition === "idle",
  });
  const pauseEpisodeHintVisible = !isDesktop && fs && active && kind === "video" && paused && !err && !scrubbing && !controlsLocked && episodes.length > 1;
  useStickyToast(pauseEpisodeHintVisible, tr("feed.ep2", curEp, ` / ${episodes.length}`), "playback-hint", "info");
  useEffect(() => { setBarScrubbing(scrubbing || holdSpeed > 0 || showHoldGuide); }, [scrubbing, holdSpeed, showHoldGuide]);

  const effRate = holdSpeed || lockedRate || rate;
  /* The pinch-zoom reset capsule fades in place without unmounting (issue #19). */
  const capsuleOn = !fs && !clean && !isDesktop && zoom.s > 1.05;

  /* 若用户在视频首帧宽高解析出来前已点进全屏，解析出横屏后自动补发横屏方向请求 */
  useEffect(() => {
    if (!active || isDesktop || !fs || !landscapeVideo || vpLandscape) return;
    requestLandscapeOrientation();
  }, [active, isDesktop, fs, landscapeVideo, vpLandscape, requestLandscapeOrientation]);

  /* With filtering enabled, details are the gate: no media is requested before tags settle. */
  useEffect(() => {
    if (!active) return;
    const epoch = lineEpoch;
    const candidates = filtering
      ? [effectiveVideoIds[index], effectiveVideoIds[index + 1], effectiveVideoIds[index - 1]]
      : [effectiveVideoIds[index]];
    const need = candidates.filter((id): id is number => id !== undefined);
    need.forEach(id => {
      const key = `${accountScope}:${epoch}:${kind}:${id}`;
      const hasItem = kind === "post" ? Boolean(postsRef.current[id]) : Boolean(detailsRef.current[id]);
      if ((checkedRef.current[key] && hasItem) || tagErrorsRef.current[key]) return;
      const request = kind === "post" ? api.post(id) : requestDetail(id);
      request.then(value => {
        if (!mounted.current || actionContext.current.accountScope !== accountScope || actionContext.current.lineEpoch !== epoch) return;
        if (!value) {
          setTagError(key, tr("feed.tagsUnavailablePleaseRetry"));
          return;
        }
        if (kind === "post") putBoundedPost(id, value as Post);
        else putBoundedDetail(id, value as Detail);
        clearTagError(key);
        markChecked(key);
      }).catch(error => {
        if (mounted.current && actionContext.current.accountScope === accountScope && actionContext.current.lineEpoch === epoch) {
          setTagError(key, error instanceof Error ? error.message : tr("feed.tagsUnavailablePleaseRetry"));
        }
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, kind, index, effectiveVideoIds, proxyRetry, lineEpoch, accountScope, requestDetail, filtering]);

  /* 相关推荐只在用户打开详情时拉取，避免和首播抢占网络。 */
  useEffect(() => {
    if (!active || !curId || kind !== "video" || !allowed || !capabilities.detail.related || (panel !== "detail" && !seatedDetail) || relatedByVideoRef.current[relatedKey]) return;
    api.related(curId).then((r) => {
      if (mounted.current) putRelated(relatedKey, r?.items || []);
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, curId, kind, allowed, panel, seatedDetail, relatedKey]);

  /* 拉播放地址 */
  useEffect(() => {
    if (!active || kind !== "video" || !curId || !allowed || (!capabilities.playback.hls && !capabilities.playback.mp4)) return;
    if (playUrlsRef.current[playKey]) return;
    let alive = true;
    requestPlay(curId, curEp)
      .then((info) => {
        if (!alive || !isCurrentPlayback()) return;
        const hevcStream = info?.streams?.hevc || info?.video_url_hevc || "";
        const streamUrl = info?.streams?.main || info?.video_url || hevcStream;
        const raw = info as unknown as Record<string, unknown>;
        const streams = (raw.streams ?? {}) as Record<string, unknown>;
        const streamKind = streams.main ? "main" : info?.video_url ? "video_url" : hevcStream ? "hevc" : "-";
        let host = "?";
        try { host = new URL(streamUrl || "").host || "?"; } catch { /* 空地址或非 URL */ }
        logLine(
          `[play] id=${curId} ep=${curEp} src=${streamUrl ? "y" : "n"} kind=${streamKind} host=${host}` +
          (streamUrl ? "" : ` status=${String(raw.status ?? "?")} msg=${String(raw.msg ?? "")}`),
        );
        tracePlayback("play.resolve", {
          video_id: curId, episode: curEp, resolved: !!streamUrl, kind: streamKind, host,
          status: raw.status ?? null, msg: String(raw.msg ?? "") || null,
        });
        if (!streamUrl) throw new Error(tr("feed.noPlaybackStreamAvailable"));
        putPlayUrl(playKey, streamUrl);
        if (hevcStream) putHevcUrl(playKey, hevcStream);
        recordPlayStart(curId, curEp, info?.duration);
      })
      .catch((e) => { if (alive) setErr((e as Error).message || tr("feed.failedToResolvePlaybackUrl")); });
      return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, curId, curEp, proxyRetry, allowed, permissionKey, requestPlay, capabilities.playback.hls, capabilities.playback.mp4]);

  /* 当前集起播后按 episodes 数组顺序预取下一集，进入片尾窗口再预热下一集 m3u8 / key / 首片。 */
  const curEpIndex = episodes.findIndex((e) => e.ep_num === curEp);
  const nextEpisodeNum = curEpIndex >= 0 ? episodes[curEpIndex + 1]?.ep_num : undefined;
  const nextEpKey = nextEpisodeNum !== undefined ? `${accountScope}:${curId}:${nextEpisodeNum}` : "";
  const nextFeedEp = nextVideoId ? resolvePrefetchEp(nextVideoId, details[nextVideoId]) : 1;
  const nextFeedKey = nextVideoId ? `${accountScope}:${nextVideoId}:${nextFeedEp}` : "";
  const preheatReady = active && kind === "video" && allowed && playingKey === playKey && !paused && !err;
  useNextEpisodeUrlPrefetch({
    active, curId, nextEpisode: nextEpisodeNum, kind, allowed, playingKey, playKey,
    accountScope, permissionKey, hasNextUrl: Boolean(nextEpKey && playUrls[nextEpKey]), playGuard, requestPlay, putPlayUrl, putHevcUrl,
  });
  useNextEpisodePreheat({
    enabled: preheatReady && nextEpisodeNum !== undefined, clock: playbackClock, duration, preferDirect,
    nextUrl: nextEpKey ? (preferHevc && hevcUrls[nextEpKey] ? hevcUrls[nextEpKey] : playUrls[nextEpKey] || "") : "",
    scopeKey: `${accountScope}:${lineEpoch}:${proxyRetry}:${permissionKey}:${curId}:${nextEpisodeNum ?? 0}:${preferHevc ? "h" : "m"}`,
    nextFeedEnabled: preheatReady && Boolean(nextVideoId),
    nextFeedUrl: nextFeedKey ? (preferHevc && hevcUrls[nextFeedKey] ? hevcUrls[nextFeedKey] : playUrls[nextFeedKey] || "") : "",
    nextFeedScopeKey: `${accountScope}:${lineEpoch}:${proxyRetry}:${permissionKey}:feed:${nextVideoId ?? 0}:${nextFeedEp}:${preferHevc ? "h" : "m"}`,
  });
  useNextVideoPrefetch({
    active, mounted, curId, index, nextVideoId, kind, mode, allowed, playingKey, playKey,
    nextFeedKey, hasNextFeedUrl: Boolean(nextFeedKey && playUrls[nextFeedKey]), permissionKey, accountScope,
    lineEpoch, filtering, blockReason, onBlocked, requestDetail, requestPlay, hasHistoryFor,
    resolvePrefetchEp, idsRef, detailsRef, playGuard, putDetail: putBoundedDetail, markChecked, putPlayUrl, putHevcUrl, hasPlayUrl,
  });

  /* 切换条目/集数时重置播放状态 */
  useEffect(() => {
    setDuration(0); setErr(""); setWaiting(kind === "video" && (capabilities.playback.hls || capabilities.playback.mp4)); setPaused(false);
    setPlayingKey("");
    playbackClock.publish(0);
    setPortraitFit("contain");
  }, [playKey, kind, playbackClock, setPortraitFit, capabilities.playback.hls, capabilities.playback.mp4]);

  /* 音量/静音同步（移动端固定 1.0 软件增益，避免旧轮盘低音量导致静音孤儿态） */
  const effectiveVolume = isDesktop ? volume : 1;
  useEffect(() => { videoRef.current?.mute(muted); }, [muted]);
  useEffect(() => { videoRef.current?.volume(effectiveVolume); }, [effectiveVolume]);
  /* 倍速同步（长按 2x / 锁定 2x / 基准倍速） */
  useEffect(() => { videoRef.current?.rate(effRate); }, [effRate, playKey]);

  /* 键盘（面板打开时仍保留播控与面板切换快捷键） */
  const canPlayMedia = capabilities.playback.hls || capabilities.playback.mp4;
  useFeedKeyboard({
    active, allowed, controlsLocked, showHoldGuide, tagMenu, searching, shortcutsOpen, setShortcutsOpen,
    isDesktop, mode, kind, hasVideoUrl: Boolean(post?.video_url), canPlay: canPlayMedia,
    canSearch: capabilities.search, canComments: capabilities.detail.comments, canEpisodes: capabilities.detail.episodes,
    panel, setPanel, closePanels, setSearching, videoRef, playbackClock, duration, effRate, setRate, onUnlockSpeed: unlockSpeed,
    muted, setMuted, volume, setVolume, fs, landscapeVideo, toggleFull, enterFs, exitFs, setTheater,
    togglePlayback, stepDir, onLike, onFav, toast,
  });

  useMediaSession({
    active: active && allowed && (Boolean(playUrl) || (kind === "video" && canPlayMedia && curId !== undefined)) && !err && !tagMenu && !showHoldGuide && !searching && !shortcutsOpen,
    getVideo: () => videoRef.current?.el() ?? null,
    backgroundPlay: prefs.backgroundPlay,
    autoPip: prefs.autoPip,
    title: meta.title && episodes.length > 1 ? `${meta.title}${tr("feed.ep", curEp)}` : meta.title,
    artist: meta.author,
    album: activeSource?.name || "",
    posterUrl,
    mediaKey: `${playKey}:${playUrl ? "1" : "0"}`,
    playing: !paused && !waiting && !err && playingKey === playKey,
    muted,
    duration,
    playbackRate: effRate,
    canPrev: canStep(-1),
    canNext: canStep(1),
    onPlay: () => videoRef.current?.play("media_session"),
    onPause: () => videoRef.current?.pause("media_session"),
    onToggle: togglePlayback,
    onPrev: () => stepDir(-1),
    onNext: () => stepDir(1),
    onSeekTo: (t) => { videoRef.current?.seek(t, "media_session"); playbackClock.publish(t); },
  });

  /* 安卓返回键：面板打开时先关面板（按活跃实例栈式注册，不覆盖其他页面拦截器） */
  useEffect(() => {
    if (!active || !panel) return undefined;
    return registerOverlayBack(() => { setPanel(null); return true; });
  }, [active, panel]);

  const pictureEnhancement = useMemo(
    () => ({ enabled: prefs.enhanceMode === "detail", strength: prefs.enhanceStrength }),
    [prefs.enhanceMode, prefs.enhanceStrength],
  );
  const srTestOptions = useMemo(() => ({
    scale: prefs.srTestScale,
    detailGain: prefs.srTestDetailGain,
    portraitContrast: prefs.srTestPortraitContrast,
    deblock: prefs.srTestDeblock,
    grain: prefs.srTestGrain,
    faceMask: prefs.srTestFaceMask,
  }), [prefs.srTestScale, prefs.srTestDetailGain, prefs.srTestPortraitContrast, prefs.srTestDeblock, prefs.srTestGrain, prefs.srTestFaceMask]);

  if (curId && mode === "home" && blocked) {
    return <div className="absolute inset-0 bg-black flex items-center justify-center" inert={!active || undefined} aria-hidden={!active || undefined}>
      {active && <Loader className="w-9 h-9 spinner" label={tr("feed.skippingBlockedItem")} />}
    </div>;
  }

  if (curId && filtering && !tagsReady && !tagErrors[tagKey]) {
    return <div className="absolute inset-0 bg-black flex items-center justify-center" inert={!active || undefined} aria-hidden={!active || undefined}>
      {active && <Loader className="w-9 h-9 spinner" label={tr("feed.loadingContent")} />}
    </div>;
  }

  if (curId && filtering && !tagsReady && tagErrors[tagKey]) {
    return <div className="absolute inset-0 bg-black flex flex-col items-center justify-center gap-3" inert={!active || undefined} aria-hidden={!active || undefined}>
      <span className="text-[13px] text-white/70">{tr("feed.unableToLoadContentRightNow")}</span>
      <Button onClick={() => {
        clearTagError(tagKey);
        setProxyRetry(value => value + 1);
      }} className="min-h-11 rounded-full bg-white/10 px-4 text-white">{tr("common.retry")}</Button>
    </div>;
  }

  if (!effectiveVideoIds.length) {
    return <div className="absolute inset-0 bg-black flex flex-col items-center justify-center gap-3" inert={!active || undefined} aria-hidden={!active || undefined}>
      <span className="text-[14px] text-white/70">{tr("feed.noPlayableItemsInCurrentList")}</span>
      <PreferenceStorageNotice className="mx-4 max-w-sm" />
      {onBack && <Button onClick={onBack} className="min-h-11 rounded-full bg-white/10 px-5 text-white">{tr("common.back")}</Button>}
    </div>;
  }

  const itemSurfaceKey = `${accountScope}:${lineEpoch}:${kind}:${curId}`;
  if (playUrl) surfaceItemKeyRef.current = itemSurfaceKey;
  const keepVideoSurface = Boolean(playUrl) || (kind === "video" && surfaceItemKeyRef.current === itemSurfaceKey);
  const feedWindow = computeFeedWindow(effectiveVideoIds.length, index, renderIndex, fs || fullscreen);
  const activeZoom = pinchRef.current ? liveZoomRef.current : zoom;

  const duoDocked = !isDesktop && !fs && (duo.splitMode === "side-third" || duo.splitMode === "side-half") && !!panel && panel !== "more";
  const duoSeated = !isDesktop && !fs && duo.splitMode === "seated";
  const inlineTopTools = !isDesktop && (fs || mode === "context");
  const mobileTopTools = !isDesktop ? (
    <FeedMobileTopTools inline={inlineTopTools}
      isDesktop={isDesktop} controlsLocked={controlsLocked} active={active && !searching} fs={fs} idle={chromeIdle}
      rotated={rotated} vpLandscape={vpLandscape} clean={clean} currentQuality={playUrl ? (preferHevc && hevcUrl && playUrl === hevcUrl ? "HD" : "SD") : null}
      onToggleQuality={playUrl && hevcUrl && mainUrl && hevcUrl !== mainUrl ? () => { const next = !preferHevc; setPreferHevc(next); toast(next ? tr("feed.switchedToHdHevc") : tr("feed.switchedBackToStandardQuality"), "ok", "playback-hint"); } : undefined}
      muted={muted} onToggleMuted={() => setMuted(value => !value)}
      onLock={kind === "video" || post?.video_url ? lockControls : undefined}
      onOpenMore={() => setPanel("more")}
      playbackDisabled={kind === "video" && !capabilities.playback.hls && !capabilities.playback.mp4}
      searchLabel={kind === "post" ? tr("feed.searchPosts") : tr("feed.searchVideos")}
      onSearch={mode === "context" && capabilities.search ? () => { closePanels(); setSearching(true); } : undefined}
    />
  ) : null;
  return (
    <div
      ref={playerRootRef}
      className={`hg-player-ui ${rotated ? "fs-landscape" : (!isDesktop && fs ? "fs-immersive" : "absolute inset-0")} overflow-hidden bg-black player-root ${controlsLocked ? "is-locked" : ""} ${isDesktop ? "player-surface" : ""} ${theater ? "is-theater" : ""} ${isDesktop && chromeIdle && !controlsLocked ? "is-idle" : ""}`}
      data-clean={clean}
      data-scrubbing={desktopScrubbing ? "true" : undefined}
      data-duo-docked={duoDocked || undefined}
      data-duo-seated={duoSeated || undefined}
      data-orient-transition={orientTransition !== "idle" ? orientTransition : undefined}
      inert={mode === "home" ? undefined : (!active || undefined)}
      aria-hidden={!active || undefined}
      {...stageProps}>
      <div className="absolute inset-0" inert={controlsLocked}>
        {/* 移动端全系 WebView（Android / HarmonyOS / iOS）均不叠加全屏 blur-3xl 封面背景，
            避免在视频解码与快速上下切滑期间额外占用 GPU 合成与离屏模糊管线。 */}

        <div ref={boxRef} onScroll={onScroll} {...chromeSwipeProps}
          className={`feed-left-stage absolute inset-y-0 left-0 no-bar ${!isDesktop || fs || fullscreen ? "overflow-hidden" : orientTransition !== "idle" ? "overflow-y-scroll overscroll-y-contain" : "overflow-y-scroll snap-y snap-mandatory overscroll-y-contain"}`}
          style={{ right: isDesktop && panel ? "var(--desktop-dock-w, 372px)" : duoDocked ? (duo.hingeGap > 0 ? `calc(${duo.dockWidth} + ${duo.hingeGap}px)` : duo.dockWidth) : 0, bottom: duoSeated ? `calc(100% - ${duo.topStageHeight})` : 0, touchAction: isDesktop ? undefined : "pan-x", transition: orientTransition !== "idle" ? "none" : "right var(--duo-dock-motion, .3s cubic-bezier(.2,0,0,1)), bottom .28s cubic-bezier(.22,1,.36,1)" }}>
          {feedWindow.virtualized && feedWindow.start > 0 && (
            <div aria-hidden="true" style={{ height: `${feedWindow.start * 100}%` }} />
          )}
          {effectiveVideoIds.slice(feedWindow.start, feedWindow.end + 1).map((vid, offset) => {
            const i = feedWindow.start + offset;
            const isActive = i === index;
            const sectionClass = `${(fs || fullscreen) && !isActive ? "hidden" : "relative w-full h-full"} ${isDesktop ? "snap-start snap-always " : ""}overflow-hidden`;
            // Preserve snap geometry while keeping only the active item and its
            // neighbours mounted; distant cards otherwise create many idle controls.
            if (Math.abs(i - index) > 1 && Math.abs(i - renderIndex) > 1) {
              return <section key={vid} className={sectionClass} aria-hidden="true" />;
            }
            const itemTagKey = `${accountScope}:${lineEpoch}:${kind}:${vid}`;
            if (filtering && !isActive && ((!checked[itemTagKey] && !(itemTagKey in tagsByKey)) || tagErrors[itemTagKey] || blockReason(itemTagKey in tagsByKey ? tagsByKey[itemTagKey] : (kind === "post" ? posts[vid]?.tags : details[vid]?.tags)))) {
              return <section key={vid} className={sectionClass} aria-hidden="true" />;
            }
            return (
              <section key={vid} className={sectionClass} inert={!isActive || undefined} aria-hidden={!isActive || undefined}>
                {isActive ? (
                  <div data-playback-surface="" data-mobile-hold-target={!isDesktop || undefined}
                    className="absolute inset-0" style={{ touchAction: !isDesktop || fs || swipeEp ? "none" : "pan-y" }}
                    onPointerDown={onDown} onPointerMove={onMove} onPointerUp={(e) => onUp(false, e)} onPointerCancel={(e) => onUp(true, e)} onLostPointerCapture={(e) => onUp(true, e)}>
                    {keepVideoSurface && (
                      /* 老 WebView 不认识 inset 简写；四边写法保证缩放舞台铺满（#138）。 */
                      <div ref={zoomStageRef} style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, transform: isDesktop || (activeZoom.s === 1 && activeZoom.x === 0 && activeZoom.y === 0) ? undefined : `translate3d(${activeZoom.x}px, ${activeZoom.y}px, 0) scale(${activeZoom.s})`, transformOrigin: "center center", transition: isDesktop || pinchRef.current || zoom.g ? "none" : "transform .18s ease-out" }}>
                        <VideoSurface ref={videoRef} src={playUrl} preferDirect={preferDirect} poster={posterUrl} autoPlay active={active && !tagMenu && !showHoldGuide && !searching && !shortcutsOpen} backgroundPlay={prefs.backgroundPlay} muted={muted} balanceVolume={prefs.balanceVolume}
                          pictureEnhancement={pictureEnhancement} srTestOptions={srTestOptions} onToast={toast}
                          skipTiming={kind === "video" ? (nextEpisodeNum !== undefined ? "both" : "intro") : undefined}
                          skipIntroSecs={prefs.skipIntroSecs} skipOutroSecs={prefs.skipOutroSecs}
                          initialStartTime={initialStart?.time} initialStartKey={initialStart?.key} initialStartDuration={initialStart?.duration}
                          diagnosticContext={{ active: active && !tagMenu && !showHoldGuide && !searching && !shortcutsOpen, view: mode, kind, video_id: curId, episode: curEp }}
                          volume={effectiveVolume} rate={effRate}
                          ambientGlow={ambientGlow}
                          measurementKey={measurementKey}
                          enhancementKey={permissionKey}
                          fit={!isDesktop && landscapeVideo && !fs && !vpLandscape ? portraitFit : "contain"}
                          onClick={() => { if (isDesktop) videoRef.current?.toggle(); }}
                          onTime={onTimeTick}
                          onDuration={onDurationTick}
                          onSize={(w, h, key) => {
                            if (key !== measurementKey || !isCurrentPlayback()) return false;
                            setVsize((prev) => (prev.key === key && prev.scope === permissionKey && prev.w === w && prev.h === h ? prev : { key, scope: permissionKey, w, h }));
                            return true;
                          }}
                          onPlaying={() => { if (isCurrentPlayback()) { setPaused(false); setWaiting(false); setErr(""); setPlayingKey(playKey); } }}
                          onPause={() => { if (isCurrentPlayback()) setPaused(true); }}
                          onWaiting={() => { if (isCurrentPlayback()) setWaiting(true); }}
                          onEnded={() => { if (!isCurrentPlayback()) return; if (nextEpisodeNum !== undefined) pickEp(nextEpisodeNum); }}
                          onClearError={() => { if (isCurrentPlayback()) setErr(""); }}
                          onError={(m) => {
                            if (!isCurrentPlayback()) return;
                            setErr(m); setWaiting(false);
                            if (preferHevc && hevcUrl) {
                              setPreferHevc(false);
                              toast(tr("feed.hdPlaybackFailedSwitchedBackTo"), "info");
                            }
                          }} />
                      </div>
                    )}
                    {!playUrl && (
                      <div className="absolute inset-0 pointer-events-none">
                        {(!filtering || checked[itemTagKey] || itemTagKey in tagsByKey) &&
                          <Img src={details[vid]?.cover || posts[vid]?.cover || ""} fallbacks={details[vid]?.cover_fallbacks || posts[vid]?.cover_fallbacks} eager />}
                        <div className="absolute inset-0" style={{ background: "rgba(0,0,0,.25)" }} />
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="absolute inset-0">
                    {(!filtering || checked[itemTagKey] || itemTagKey in tagsByKey) &&
                      <Img src={details[vid]?.cover || posts[vid]?.cover || ""} fallbacks={details[vid]?.cover_fallbacks || posts[vid]?.cover_fallbacks} eager={Math.abs(i - index) <= 1} shimmer={false} />}
                    <div className="absolute inset-0" style={{ background: "rgba(0,0,0,.25)" }} />
                  </div>
                )}

                {isActive && <FeedItemChrome
                  isActive={isActive} pageActive={active} isDesktop={isDesktop} fs={fs} clean={clean} controlsLocked={controlsLocked} idle={chromeIdle} rotated={rotated} mode={mode} kind={kind}
                  title={title} index={index} effectiveLength={effectiveVideoIds.length} bottomInset={bottomInset}
                  curEp={curEp} duration={duration} meta={meta} post={post} desktopScrubbing={desktopScrubbing}
                  landscapeVideo={landscapeVideo} capsuleOn={capsuleOn} zoom={zoom} setZoom={setZoom}
                  liked={liked} collected={collected} likePending={likePending} collectPending={collectPending}
                  heartBurst={heartBurst} likeCount={likeCount} collectCount={collectCount}
                  paused={paused} onTogglePlay={togglePlayback} waiting={waiting} err={err} scrubbing={scrubbing} scrubPreview={scrubPreview} barRef={barRef}
                  playbackClock={playbackClock} onBack={onBack} enterFs={enterFs} stepDir={stepDir} canStep={canStep}
                  onLike={onLike} onFav={onFav} setPanel={setPanel} openTag={openTag} openTagMenu={openTagMenu}
                  onOpenAuthor={() => { if (capabilities.catalog.authors && meta.authorId > 0) { closePanels(); push({ kind: "user", id: meta.authorId, name: meta.author }); } }}
                  muted={muted} onToggleMuted={() => setMuted(value => !value)}
                  swipeEnabled={kind === "video"} swipeEp={swipeEp} onToggleSwipe={toggleSwipeEp}
                  onLock={lockControls}
                  onBarDown={onBarDown} onBarMove={onBarMove} onBarUp={onBarUp}
                  onRetryStream={() => {
                    setErr(""); setWaiting(true);
                    if (playUrl && videoRef.current) videoRef.current.retry();
                    else setProxyRetry(value => value + 1);
                  }}
                  topTools={!fs && mode === "context" ? mobileTopTools : undefined}
                />}
              </section>
            );
          })}
          {feedWindow.virtualized && feedWindow.end < effectiveVideoIds.length - 1 && (
            <div aria-hidden="true" style={{ height: `${(effectiveVideoIds.length - 1 - feedWindow.end) * 100}%` }} />
          )}
        </div>

        <FeedPlayerShellChrome
          videoRef={videoRef} barRef={barRef} playbackClock={playbackClock}
          isDesktop={isDesktop} active={active && !searching} fs={fs} idle={chromeIdle} rotated={rotated} vpLandscape={vpLandscape}
          theater={theater} setTheater={setTheater} fullscreen={fullscreen} controlsLocked={controlsLocked}
          paused={paused} duration={duration} rate={rate} setRate={setRate} effRate={effRate} gestureCue={cue} lockedRate={lockedRate} onUnlockSpeed={unlockSpeed}
          muted={muted} setMuted={setMuted} volume={volume} setVolume={setVolume} swipeEp={swipeEp} setSwipeEp={setSwipeEp}
          preferHevc={preferHevc} setPreferHevc={setPreferHevc} hasHevc={Boolean(hevcUrl)} hasQuality={Boolean(playUrl)} onScrubbingChange={setDesktopScrubbing} portraitFit={portraitFit} setPortraitFit={setPortraitFit}
          playKey={playKey} curId={curId} curEp={curEp}
          kind={kind} meta={meta} liked={liked} collected={collected} likePending={likePending} collectPending={collectPending} onLike={onLike} onFav={onFav} likeCount={likeCount} collectCount={collectCount}
          episodes={episodes} related={related} follows={follows} followPending={followPending}
          post={post} articleHtml={articleHtml} panel={panel} setPanel={setPanel} onSeatedDetailChange={setSeatedDetail}
          scrubbing={scrubbing} scrubPreview={scrubPreview} onBarDown={onBarDown} onBarMove={onBarMove} onBarUp={onBarUp}
          pickEp={pickEp} desktopNext={desktopNext} onNext={() => stepDir(1)} lockControls={lockControls} landscapeVideo={landscapeVideo} enterFs={enterFs} toggleFull={toggleFull} exitFs={exitFs}
          onFollow={onFollow} openTag={openTag} openTagMenu={openTagMenu} closePanels={closePanels} pushPage={push} toast={toast}
          topTools={fs ? mobileTopTools : undefined}
        />
      </div>

      {!inlineTopTools && mobileTopTools}
      {searching && mode === "context" && active && capabilities.search && (
        <Suspense fallback={null}>
          <InplaceSearch kind={kind} wide={isDesktop} onClose={() => setSearching(false)}
            onOpenVideo={(v, list, kw) => push({ kind: "feed", videoIds: list.map(x => x.id), index: list.findIndex(x => x.id === v.id), title: kw ? tr("common.searchWithValue", kw) : tr("common.search") })}
            onOpenPost={(p) => push({ kind: "post", id: p.id })} />
        </Suspense>
      )}
      {tagMenuMounted.current && (
        <Suspense fallback={null}>
          <TagBlockMenu open={active && tagMenu} tags={meta.tags} initialSelected={tagSelection} onClose={() => setTagMenu(false)} onSettings={openPreferences} />
        </Suspense>
      )}
      {shortcutsMounted.current && (
        <Suspense fallback={null}>
          <KeyboardShortcutsModal open={active && shortcutsOpen} onClose={() => setShortcutsOpen(false)}
            isDesktop={isDesktop} mode={mode} kind={kind} hasVideoUrl={Boolean(post?.video_url)}
            canPlay={canPlayMedia} canSearch={capabilities.search}
            canComments={capabilities.detail.comments} canEpisodes={capabilities.detail.episodes} />
        </Suspense>
      )}
      {!isDesktop && <MobileHoldGuide open={showHoldGuide} onClose={holdGuide.dismiss} bottomInset={bottomInset} />}
      {controlsLocked && <PlaybackLock active={active} rotated={rotated} immersive={!isDesktop && fs && !rotated} hideUnlockUntilTapped={!isDesktop} onBlocked={notifyLocked}
        onUnlock={() => {
          setControlsLocked(false);
          setClean(false);
          wake();
          toast(tr("feed.unlocked"), "info", "playback-hint");
        }} />}
    </div>
  );
}
