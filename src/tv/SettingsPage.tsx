import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, APP_VERSION, hostOf, isPictureEnhanceSupported, type CacheStatsReport, type LineState, type LineItem, type PairedPeerSummary, type ProxyState, type SourceStateSnapshot } from "../shared/api/api";
import { classifyApiError } from "../shared/api/errorFormat";
import {
  clearPlaybackLog,
  formatLogSize,
  initPlaybackLog,
  LOG_LIMIT_TIERS,
  refreshPlaybackLogStatus,
  setPlaybackLog,
  setPlaybackLogLimit,
  usePlaybackLog,
} from "../shared/diagnostics/playbackDiagnostics";
import {
  BUILTIN_METAS,
  compareByEnglishName,
  downloadAndApplyLocale,
  filterDownloadablePacks,
  formatLocaleOptionSummary,
  getLocaleMeta,
  N_,
  refreshLocaleRegistry,
  removeLocalePack,
  setLocale,
  tr,
  trDynamic,
  useLocaleCatalog,
  type DownloadTaskState,
  type MessageKey,
} from "../shared/i18n";
import { formatPackSize } from "../shared/i18n/packs";
import { autoLineEnabled, setAutoLine, pickLine } from "../shared/network/autoLine";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { UsageAgreementText } from "../shared/ui/UsageAgreement";
import { setTvDisplay, useTvDisplay } from "./display";
import { lockTvSession, useTvPin } from "./pinLock";
import { setPlaybackPreferences, usePlaybackPreferences } from "./preferences";
import { TvPinSettingsModal, type TvPinModalMode } from "./TvPinGate";
import TvLanPushPanel from "./TvLanPushPanel";
import { useTv } from "./TvProvider";
import { Logo } from "../shared/ui/icons";
import { TvModal } from "./ui";
import { buildDemoOfflinePackageJson, isDemoOfflineSource } from "../shared/lib/demoSource";
import {
  cancelTvUpdateDownload,
  checkTvUpdate,
  downloadAndInstallTvUpdate,
  formatApkSize,
  installCachedTvUpdate,
  resetCachedTvUpdate,
  summarizeReleaseNotes,
  useTvUpdater,
} from "./updater";

const groups = [
  "播放偏好",
  "画面边距",
  "语言",
  "启动密码",
  "标签屏蔽",
  "手机同步",
  "视频源",
  "线路",
  "网络",
  "缓存",
  "日志",
  "关于",
] as const;
type SettingsGroup = (typeof groups)[number];
const GROUP_LABELS: Record<SettingsGroup, MessageKey> = {
  "播放偏好": N_("tv.settings.group.playback"),
  "画面边距": N_("tv.settings.group.margins"),
  "语言": N_("settings.language.title"),
  "启动密码": N_("tv.settings.group.pin"),
  "标签屏蔽": N_("tv.blockedTags"),
  "手机同步": N_("tv.settings.group.phoneSync"),
  "视频源": N_("nav.sources"),
  "线路": N_("network.line"),
  "网络": N_("settings.network"),
  "缓存": N_("tv.cache"),
  "日志": N_("tv.settings.group.logs"),
  "关于": N_("tv.settings.group.about"),
};
const isSettingsGroup = (value: string, list: readonly SettingsGroup[]): value is SettingsGroup =>
  (list as readonly string[]).includes(value);
const CACHE_LIMIT_TIERS = [128, 256, 512, 1024, 0] as const;
const formatLimit = (mb: number) => mb === 0 ? tr("settings.unlimited") : mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
const formatCacheBytes = (bytes: number) => bytes >= 1024 * 1024 * 1024
  ? `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace(/\.0+$/, "")} GB`
  : bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`
    : bytes >= 1024
      ? `${Math.round(bytes / 1024)} KB`
      : bytes > 0 ? "< 1 KB" : "0 KB";

function formatSyncTime(ts: number) {
  if (!ts) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (diff < 60) return tr("tv.justNow");
  if (diff < 3600) return tr("tv.syncedMAgo", Math.floor(diff / 60));
  if (diff < 86400) return tr("tv.syncedHAgo", Math.floor(diff / 3600));
  return tr("tv.syncedDAgo", Math.floor(diff / 86400));
}

function isPackDownloading(task?: DownloadTaskState): boolean {
  return Boolean(task && task.phase !== "error" && task.phase !== "ready");
}

function formatTvPackPhase(task: DownloadTaskState): string {
  if (task.phase === "connecting") return tr("i18n.connecting");
  if (task.phase === "verifying") return tr("i18n.verifying");
  if (task.phase === "saving") return tr("common.saving");
  if (task.percent !== null) return `${task.percent}%`;
  return tr("i18n.downloading");
}

export default function SettingsPage({ requestedGroup }: { requestedGroup?: { group: string; seq: number } | null } = {}){
  const localeCatalog = useLocaleCatalog();
  const locale = localeCatalog.locale;
  const [localeBusy, setLocaleBusy] = useState(false);
  const { activeSource, sourceState } = useTv();
  const allowLines = sourceState === "unsupported" || Boolean(activeSource?.capabilities.lines);
  const visibleGroups: readonly SettingsGroup[] = allowLines ? groups : groups.filter((g): g is SettingsGroup => g !== "线路");
  const [group,setGroup]=useState<SettingsGroup>(()=>requestedGroup&&isSettingsGroup(requestedGroup.group,visibleGroups)?requestedGroup.group:visibleGroups[0]),[message,setMessage]=useState(""),[busy,setBusy]=useState(false),[agreement,setAgreement]=useState(false),[pinModal,setPinModal]=useState<TvPinModalMode|null>(null);
  const [lines,setLines]=useState<LineState|null>(null),[proxy,setProxy]=useState<ProxyState|null>(null),[auto,setAuto]=useState(autoLineEnabled);
  const [sources,setSources]=useState<SourceStateSnapshot|null>(null);
  const [managingSources,setManagingSources]=useState(false);
  const [selectedSourceIds,setSelectedSourceIds]=useState<Set<string>>(()=>new Set());
  const [batchRemoveConfirm,setBatchRemoveConfirm]=useState(false);
  const [peers,setPeers]=useState<PairedPeerSummary[]>([]);
  const [cacheInfo,setCacheInfo]=useState<CacheStatsReport|null>(null);
  const [mirrors,setMirrors]=useState<LineItem[]>([]),[mirrorError,setMirrorError]=useState("");
  const operation = useRef(false);
  const preferences=useContentPreferences(),display=useTvDisplay(),playback=usePlaybackPreferences(),pin=useTvPin(),updater=useTvUpdater(),playbackLog=usePlaybackLog();
  useEffect(()=>{ void initPlaybackLog(); },[]);
  useEffect(()=>{
    if(!visibleGroups.includes(group))setGroup(visibleGroups[0]);
  },[allowLines,group,visibleGroups]);
  useEffect(()=>{
    if(requestedGroup&&isSettingsGroup(requestedGroup.group,visibleGroups))setGroup(requestedGroup.group);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[requestedGroup?.seq]);
  useEffect(()=>{
    let current=true, generation=0;
    const refresh=()=>{const token=++generation;setAuto(autoLineEnabled());void Promise.all([allowLines?api.lineState():Promise.resolve(null),api.proxyState(),api.sourceState().catch(()=>null)]).then(([l,p,s])=>{if(current&&token===generation){setLines(l);setProxy(p);if(s)setSources(s);}}).catch(e=>{if(current&&token===generation)setMessage(String(e));});};
    refresh();
    const events=["hg:line-changed","hg:proxy-changed","hg:auto-line-changed","hg:source-changed"];
    events.forEach(name=>window.addEventListener(name,refresh));
    return()=>{current=false;events.forEach(name=>window.removeEventListener(name,refresh));};
  },[allowLines]);
  const readMirrors=async()=>{if(!allowLines)return;setMirrorError("");try{const result=await api.lineMirrors();setMirrors(result.items);}catch(e){setMirrorError(String(e));}};
  const refreshSources=()=>{void api.sourceState().then(setSources).catch(()=>{});};
  const refreshPeers=()=>{void api.tvPeerList().then(setPeers).catch(()=>{});};
  const refreshCache=()=>api.cacheStats().then(s=>{if(s&&typeof s.usedBytes==="number")setCacheInfo(s);}).catch(()=>{});
  const cacheLimitMb = cacheInfo ? (cacheInfo.unlimited || cacheInfo.limitMb === 0 ? 0 : (cacheInfo.limitMb ?? Math.round(cacheInfo.limitBytes / (1024 * 1024)))) : 128;
  const logLimitMb = playbackLog.unlimited || playbackLog.limitMb === 0 ? 0 : playbackLog.limitMb;
  const logUnlimited = logLimitMb === 0;
  useEffect(()=>{
    if(group==="语言")void refreshLocaleRegistry();
    if(group==="线路"&&allowLines)void readMirrors();
    if(group==="视频源")refreshSources();
    else { setManagingSources(false); setSelectedSourceIds(new Set()); setBatchRemoveConfirm(false); }
    if(group==="缓存")void refreshCache();
    if(group==="日志")void refreshPlaybackLogStatus();
    if(group==="手机同步"){
      refreshPeers();
      let unlisten: (() => void) | null = null;
      void listen("hg:tv-peers-changed", () => refreshPeers()).then(fn => { unlisten = fn; }).catch(()=>{});
      return () => { unlisten?.(); };
    }
  },[group,allowLines]);
  const run=async(action:()=>Promise<unknown>,success=tr("common.saved"))=>{if(operation.current)return;operation.current=true;setBusy(true);setMessage("");try{await action();if(success)setMessage(success);}catch(e){setMessage(e instanceof Error&&e.message?trDynamic(e.message):String(e));}finally{operation.current=false;setBusy(false);}};
  const availableLines=[...new Map([...(lines?.fixed||[]),...mirrors].map(line=>[line.url,line])).values()];
  const hasUpdate=Boolean(updater.info?.has_update);
  const apkSize=formatApkSize(updater.info?.asset?.size);
  const notes=summarizeReleaseNotes(updater.info?.notes);
  const prog=updater.progress;
  const sizeDetail=prog?.downloaded?` · ${formatApkSize(prog.downloaded)}${prog.total?` / ${formatApkSize(prog.total)}`:""}`:"";
  const progressText=prog
    ?prog.phase==="connecting"
      ?tr("tv.connectingToDownloadSource")
      :prog.phase==="verifying"
        ?tr("tv.verifyingUpdatePackage")
        :prog.percent!=null
          ?`${tr("tv.downloadingUpdatePercent",prog.percent)}${sizeDetail}`
          :`${tr("tv.downloadingUpdate")}${sizeDetail}`
    :"";
  const showUpdateCard=updater.status==="up-to-date"||updater.status==="available"||updater.status==="downloaded"
    ||updater.status==="downloading"||!!updater.installerMessage||!!updater.error;
  const primaryUpdateLabel=updater.status==="checking"?tr("tv.checkingForUpdates")
    :updater.status==="downloading"?tr("tv.cancelDownload")
    :updater.status==="downloaded"?(updater.info?.latest?tr("tv.installDownloadedV",updater.info.latest):tr("tv.installDownloadedUpdate"))
    :updater.status==="available"&&updater.info?.asset?.url?tr("tv.updateToV",updater.info.latest)
    :tr("common.checkForUpdates");
  const onPrimaryUpdate=()=>{
    if(updater.status==="downloading"){cancelTvUpdateDownload();return;}
    if(updater.status==="downloaded"){installCachedTvUpdate();return;}
    if(updater.status==="available"&&updater.info?.asset?.url){void downloadAndInstallTvUpdate();return;}
    void checkTvUpdate(true);
  };
  return <><header className="tv-page-heading"><h1>{tr("nav.settings")}</h1></header><div className="tv-settings">
    <div className="tv-settings-groups" data-tv-region="settings-groups" data-tv-columns="1">{visibleGroups.map(name=><button data-tv-focus={`settings-${name}`} aria-pressed={group===name} key={name} onClick={()=>{setGroup(name);setMessage("");}}>{tr(GROUP_LABELS[name])}{name==="关于"&&hasUpdate&&<span className="tv-badge">{tr("tv.new2")}</span>}</button>)}</div>
    <section className="tv-settings-options"><h2>{tr(GROUP_LABELS[group])}</h2><p role="status">{busy?tr("tv.applying"):message||preferences.storageError}</p>
      {group==="播放偏好"&&<>
        <div className="tv-pref-card tv-pref-toggle-row">
          <h3>{tr("tv.defaultSpeed")}</h3>
          <div className="tv-options" data-tv-region="default-rate">{[0.75,1,1.25,1.5,2].map(rate=><button role="radio" aria-checked={playback.rate===rate} data-tv-focus={`rate-${rate}`} key={rate} onClick={()=>{try{setPlaybackPreferences({rate});}catch(e){setMessage(String(e));}}}>{rate}×</button>)}</div>
        </div>
        <div className="tv-pref-card tv-pref-toggle-row">
          <h3>{tr("tv.defaultQuality")}</h3>
          <div className="tv-options" data-tv-region="default-quality">{(["main","hevc"] as const).map(quality=><button key={quality} role="radio" aria-checked={playback.quality===quality} data-tv-focus={`quality-${quality}`} onClick={()=>{try{setPlaybackPreferences({quality});}catch(e){setMessage(String(e));}}}>{quality==="main"?tr("player.standard"):tr("tv.hdHevcIfAvailable")}</button>)}</div>
        </div>
        {isPictureEnhanceSupported() && <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="picture-enhancement-toggle">
          <h3 id="tv-picture-enhancement-label">{tr("common.pictureEnhancement")}</h3>
          <button
            role="switch"
            aria-labelledby="tv-picture-enhancement-label"
            aria-checked={playback.pictureEnhancement}
            data-tv-focus="picture-enhancement"
            onClick={() => {
              try { setPlaybackPreferences({ pictureEnhancement: !playback.pictureEnhancement }); }
              catch (error) { setMessage(String(error)); }
            }}
          >{playback.pictureEnhancement ? tr("common.enabled") : tr("common.disabled")}</button>
        </div>}
        <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="autoplay-toggle">
          <div className="tv-pref-toggle-copy">
            <h3>{tr("tv.autoPlayNextEpisode")}</h3>
            <p>{tr("tv.automaticallyPlayTheNextEpisodeWhen")}</p>
          </div>
          <button role="switch" aria-checked={playback.autoplayNext} data-tv-focus="autoplay-next" onClick={()=>{try{setPlaybackPreferences({autoplayNext:!playback.autoplayNext});}catch(e){setMessage(String(e));}}}>{playback.autoplayNext?tr("common.enabled"):tr("common.disabled")}</button>
        </div>
        <div className="tv-pref-card">
          <div className="tv-pref-head"><h3>{tr("settings.skipIntro")}</h3><span className="tv-pref-hint">{tr("tv.autoSkipAtStartIgnoredOn")}</span><span className="tv-pref-value">{playback.skipIntroSecs>0?tr("settings.s",playback.skipIntroSecs):tr("common.disabled")}</span></div>
          <div className="tv-options" data-tv-region="skip-intro-preset">
            {([0,30,60,90,120] as const).map(secs=><button key={secs} role="radio" aria-checked={playback.skipIntroSecs===secs} data-tv-focus={`skip-intro-${secs}`} onClick={()=>{try{setPlaybackPreferences({skipIntroSecs:secs});}catch(e){setMessage(String(e));}}}>{secs===0?tr("common.off"):tr("settings.s",secs)}</button>)}
            <span className="tv-pref-step-divider" aria-hidden="true" />
            <button data-tv-focus="skip-intro-minus" disabled={playback.skipIntroSecs<=0} aria-label={tr("settings.decreaseIntroSkipBy5Seconds")} onClick={()=>{try{setPlaybackPreferences({skipIntroSecs:Math.max(0,playback.skipIntroSecs-5)});}catch(e){setMessage(String(e));}}}>{tr("tv.n5s")}</button>
            <button data-tv-focus="skip-intro-plus" disabled={playback.skipIntroSecs>=600} aria-label={tr("settings.increaseIntroSkipBy5Seconds")} onClick={()=>{try{setPlaybackPreferences({skipIntroSecs:Math.min(600,playback.skipIntroSecs+5)});}catch(e){setMessage(String(e));}}}>{tr("tv.plus5s")}</button>
          </div>
        </div>
        <div className="tv-pref-card">
          <div className="tv-pref-head"><h3>{tr("settings.skipOutro")}</h3><span className="tv-pref-hint">{playback.autoplayNext?tr("tv.autoAdvanceNearEndPlaysThrough"):tr("tv.enableAutoPlayNextEpisodeAbove")}</span><span className="tv-pref-value">{playback.skipOutroSecs>0?(playback.autoplayNext?tr("tv.nextAtSLeft",playback.skipOutroSecs):tr("tv.sRequiresAutoNext",playback.skipOutroSecs)):tr("common.disabled")}</span></div>
          <div className="tv-options" data-tv-region="skip-outro-preset">
            {([0,30,60,90,120] as const).map(secs=><button key={secs} role="radio" aria-checked={playback.skipOutroSecs===secs} data-tv-focus={`skip-outro-${secs}`} onClick={()=>{try{setPlaybackPreferences({skipOutroSecs:secs});}catch(e){setMessage(String(e));}}}>{secs===0?tr("common.off"):tr("settings.s",secs)}</button>)}
            <span className="tv-pref-step-divider" aria-hidden="true" />
            <button data-tv-focus="skip-outro-minus" disabled={playback.skipOutroSecs<=0} aria-label={tr("settings.decreaseOutroSkipBy5Seconds")} onClick={()=>{try{setPlaybackPreferences({skipOutroSecs:Math.max(0,playback.skipOutroSecs-5)});}catch(e){setMessage(String(e));}}}>{tr("tv.n5s")}</button>
            <button data-tv-focus="skip-outro-plus" disabled={playback.skipOutroSecs>=600} aria-label={tr("settings.increaseOutroSkipBy5Seconds")} onClick={()=>{try{setPlaybackPreferences({skipOutroSecs:Math.min(600,playback.skipOutroSecs+5)});}catch(e){setMessage(String(e));}}}>{tr("tv.plus5s")}</button>
          </div>
        </div>
        <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="oled-guard-toggle">
          <div className="tv-pref-toggle-copy">
            <h3>{tr("settings.oledBurnInProtection")}</h3>
          </div>
          <button role="switch" aria-checked={playback.oledGuard} data-tv-focus="oled-guard" onClick={()=>{try{setPlaybackPreferences({oledGuard:!playback.oledGuard});}catch(e){setMessage(String(e));}}}>{playback.oledGuard?tr("common.enabled"):tr("common.disabled")}</button>
        </div>
      </>}
      {group==="画面边距"&&<><p>{tr("tv.backgroundAndVideoAlwaysFillThe")}</p>{([["horizontal",N_("tv.horizontal")],["top",N_("tv.top")],["bottom",N_("tv.bottom")]] as const).map(([key,label])=>{const labelText=tr(label);return <div className="tv-setting-row" data-tv-region={`margin-${key}`} key={key}><span>{labelText} {display[key]}%</span><button data-tv-focus={`margin-${key}-minus`} disabled={display[key]<=0} aria-label={tr("tv.decreaseMargin",labelText)} onClick={()=>{if(!setTvDisplay({...display,[key]:display[key]-1}))setMessage(tr("tv.marginsAppliedButFailedToSave"));}}>−</button><button data-tv-focus={`margin-${key}-plus`} disabled={display[key]>=12} aria-label={tr("tv.increaseMargin",labelText)} onClick={()=>{if(!setTvDisplay({...display,[key]:display[key]+1}))setMessage(tr("tv.marginsAppliedButFailedToSave"));}}>＋</button></div>;})}<button data-tv-focus="margin-reset" onClick={()=>{if(!setTvDisplay({horizontal:3,top:3,bottom:3}))setMessage(tr("tv.marginsAppliedButFailedToSave"));}}>{tr("tv.resetTo3PercentMargin")}</button></>}
      {group==="语言"&&(()=>{
        const communityInstalled = localeCatalog.installed.filter((item) => !item.builtin).sort(compareByEnglishName);
        const registryByLocale = new Map((localeCatalog.registry?.packs ?? []).map((pack) => [pack.locale, pack]));
        const downloadable = filterDownloadablePacks(localeCatalog.registry, localeCatalog.installed);
        const missingMeta = localeCatalog.missingSavedLocale ? getLocaleMeta(localeCatalog.missingSavedLocale) : null;
        return <>
          {missingMeta && localeCatalog.missingSavedLocale && (
            <div className="tv-source-card" style={{ marginBottom: ".6rem" }}>
              <div className="tv-source-head">
                <span className="tv-source-name">
                  {localeCatalog.autoRecovering
                    ? tr("i18n.restoringLanguage", formatLocaleOptionSummary(missingMeta))
                    : tr("i18n.previouslyUsedLanguageIsNotInstalled", formatLocaleOptionSummary(missingMeta))}
                </span>
              </div>
              {!localeCatalog.autoRecovering && (
                <div className="tv-source-actions-row" data-tv-region="locale-recovery">
                  <button
                    data-tv-focus="locale-recover"
                    disabled={localeBusy}
                    onClick={() => {
                      setMessage("");
                      void downloadAndApplyLocale(localeCatalog.missingSavedLocale!).then((ok) => {
                        if (!ok) setMessage(tr("i18n.downloadFailed"));
                      });
                    }}
                  >{tr("i18n.restoreLanguage")}</button>
                </div>
              )}
            </div>
          )}
          <h3>{tr("i18n.builtInLanguages")}</h3>
          <div className="tv-options" role="radiogroup" aria-label={tr("i18n.builtInLanguages")} data-tv-region="locale-builtin">
            {BUILTIN_METAS.map((item) => {
              const active = locale === item.code;
              return (
                <button
                  key={item.code}
                  role="radio"
                  aria-checked={active}
                  data-tv-focus={`locale-${item.code}`}
                  disabled={localeBusy}
                  onClick={() => {
                    if (localeBusy || (active && !localeCatalog.missingSavedLocale)) return;
                    setLocaleBusy(true);
                    setMessage("");
                    void setLocale(item.code)
                      .catch((e) => setMessage(e instanceof Error && e.message ? trDynamic(e.message) : tr("i18n.loadFailed")))
                      .finally(() => setLocaleBusy(false));
                  }}
                >
                  {formatLocaleOptionSummary(item)}
                </button>
              );
            })}
          </div>
          {communityInstalled.length > 0 && (
            <>
              <h3>{tr("i18n.downloadedCommunityPacks")}</h3>
              <div className="tv-source-list" role="radiogroup" aria-label={tr("i18n.downloadedCommunityPacks")}>
                {communityInstalled.map((item) => {
                  const active = locale === item.code;
                  const regPack = registryByLocale.get(item.code);
                  const task = localeCatalog.downloads[item.code];
                  const downloading = isPackDownloading(task);
                  const hasUpdate = Boolean(regPack && item.packVersion && regPack.packVersion !== item.packVersion);
                  const englishName = item.englishName || item.label || item.code;
                  return (
                    <div key={item.code} className={`tv-source-card${active ? " is-active" : ""}`} style={downloading || task?.phase === "error" ? { flexWrap: "wrap" } : undefined}>
                      <div className="tv-source-head">
                        <span className="tv-source-name">{englishName}</span>
                        {item.label && item.label.toLowerCase() !== englishName.toLowerCase() && <span className="tv-source-ver">{item.label}</span>}
                        <span className="tv-source-ver">{item.code}</span>
                        {typeof item.coverage === "number" && item.coverage < 100 && <span className="tv-source-ver">{tr("i18n.percentTranslated", item.coverage)}</span>}
                        {active && <span className="tv-badge">{tr("common.active")}</span>}
                      </div>
                      <div className="tv-source-actions-row" data-tv-region={`locale-row-${item.code}`}>
                        <button
                          role="radio"
                          aria-checked={active}
                          data-tv-focus={`locale-${item.code}`}
                          disabled={localeBusy || downloading}
                          onClick={() => {
                            if (localeBusy || (active && !localeCatalog.missingSavedLocale)) return;
                            setLocaleBusy(true);
                            setMessage("");
                            void setLocale(item.code)
                              .catch((e) => setMessage(e instanceof Error && e.message ? trDynamic(e.message) : tr("i18n.loadFailed")))
                              .finally(() => setLocaleBusy(false));
                          }}
                        >
                          {active ? tr("common.active") : tr("tv.use")}
                        </button>
                        {hasUpdate && (
                          <button
                            data-tv-focus={`locale-upd-${item.code}`}
                            disabled={localeBusy || downloading}
                            onClick={() => {
                              setMessage("");
                              void downloadAndApplyLocale(item.code).then((ok) => {
                                if (!ok) setMessage(tr("i18n.downloadFailed"));
                              });
                            }}
                          >
                            {downloading && task ? formatTvPackPhase(task) : tr("i18n.update")}
                          </button>
                        )}
                        <button
                          className="tv-danger-btn"
                          data-tv-focus={`locale-rm-${item.code}`}
                          disabled={localeBusy || downloading}
                          onClick={() => {
                            if (localeBusy) return;
                            setLocaleBusy(true);
                            setMessage("");
                            void removeLocalePack(item.code)
                              .then(() => setMessage(tr("common.removed")))
                              .catch((e) => setMessage(e instanceof Error && e.message ? trDynamic(e.message) : tr("i18n.failedToRemove")))
                              .finally(() => setLocaleBusy(false));
                          }}
                        >
                          {tr("common.remove")}
                        </button>
                      </div>
                      {downloading && task && (
                        <div className="tv-update-bar" style={{ flexBasis: "100%" }} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={task.percent ?? 0}>
                          <div className="tv-update-bar-fill" style={{ width: `${Math.max(4, task.percent ?? 20)}%` }} />
                        </div>
                      )}
                      {task?.phase === "error" && (
                        <p role="alert" className="tv-lan-error" style={{ flexBasis: "100%" }}>{task.error || tr("i18n.downloadFailed")}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
          <h3>{tr("i18n.moreOfficialPacks")}</h3>
          <div className="tv-options" data-tv-region="locale-actions">
            <button
              data-tv-focus="locale-refresh"
              disabled={localeCatalog.registryStatus === "loading"}
              onClick={() => { setMessage(""); void refreshLocaleRegistry(true); }}
            >
              {localeCatalog.registryStatus === "loading" ? tr("i18n.loadingLanguages") : tr("i18n.refreshLanguageList")}
            </button>
          </div>
          {localeCatalog.registryStatus === "loading" && !localeCatalog.registry && (
            <p>{tr("i18n.loadingLanguages")}</p>
          )}
          {localeCatalog.registryStatus === "error" && (
            <>
              <p role="alert" className="tv-lan-error">{localeCatalog.registryError || tr("i18n.failedToLoadLanguages")}</p>
              <div className="tv-options" data-tv-region="locale-retry">
                <button data-tv-focus="locale-retry" onClick={() => { setMessage(""); void refreshLocaleRegistry(true); }}>{tr("common.retry")}</button>
              </div>
            </>
          )}
          {downloadable.length > 0 && (
            <div className="tv-source-list">
              {downloadable.map((pack) => {
                const task = localeCatalog.downloads[pack.locale];
                const downloading = isPackDownloading(task);
                const sizeLabel = formatPackSize(pack.sizeBytes);
                const englishName = pack.name || pack.nativeName || pack.locale;
                return (
                  <div key={pack.locale} className="tv-source-card" style={downloading || task?.phase === "error" ? { flexWrap: "wrap" } : undefined}>
                    <div className="tv-source-head">
                      <span className="tv-source-name">{englishName}</span>
                      {pack.nativeName && pack.nativeName.toLowerCase() !== englishName.toLowerCase() && <span className="tv-source-ver">{pack.nativeName}</span>}
                      <span className="tv-source-ver">{pack.locale}</span>
                      {sizeLabel && <span className="tv-source-ver">{sizeLabel}</span>}
                      {pack.coverage < 100 && <span className="tv-source-ver">{tr("i18n.percentTranslated", pack.coverage)}</span>}
                      {localeCatalog.recommendedLocale === pack.locale && <span className="tv-badge">{tr("common.recommended")}</span>}
                    </div>
                    <div className="tv-source-actions-row" data-tv-region={`locale-row-${pack.locale}`}>
                      <button
                        data-tv-focus={`locale-${pack.locale}`}
                        disabled={downloading}
                        onClick={() => {
                          setMessage("");
                          void downloadAndApplyLocale(pack.locale).then((ok) => {
                            if (!ok) setMessage(tr("i18n.downloadFailed"));
                          });
                        }}
                      >
                        {downloading && task ? formatTvPackPhase(task) : task?.phase === "error" ? tr("common.retry") : tr("i18n.download")}
                      </button>
                    </div>
                    {downloading && task && (
                      <div className="tv-update-bar" style={{ flexBasis: "100%" }} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={task.percent ?? 0}>
                        <div className="tv-update-bar-fill" style={{ width: `${Math.max(4, task.percent ?? 20)}%` }} />
                      </div>
                    )}
                    {task?.phase === "error" && (
                      <p role="alert" className="tv-lan-error" style={{ flexBasis: "100%" }}>{task.error || tr("i18n.downloadFailed")}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {localeCatalog.registry && localeCatalog.registryStatus !== "error" && downloadable.length === 0 && (
            <p>{tr("i18n.noMorePacks")}</p>
          )}
        </>;
      })()}
      {group==="启动密码"&&<><p>{tr("tv.whenEnabledA4DigitPin")}</p><div data-tv-region="pin-options" data-tv-columns="1"><button role="switch" aria-checked={pin.enabled} data-tv-focus="pin-toggle" onClick={()=>{setMessage("");setPinModal(pin.enabled?"disable":"setup");}}>{pin.enabled?tr("tv.launchPinLockOn"):tr("tv.launchPinLockOff")}</button>{pin.enabled&&<button data-tv-focus="pin-change" onClick={()=>{setMessage("");setPinModal("change");}}>{tr("tv.change4DigitPin")}</button>}{pin.enabled&&<button data-tv-focus="pin-lock-now" onClick={()=>lockTvSession()}>{tr("tv.lockAppNow")}</button>}</div></>}
      {group==="标签屏蔽"&&<><div data-tv-region="tag-switches" data-tv-columns="1"><button role="switch" aria-checked={!preferences.preferences.paused} data-tv-focus="block-paused" onClick={()=>preferences.setPaused(!preferences.preferences.paused)}>{preferences.preferences.paused?tr("tv.contentBlockingOff"):tr("tv.contentBlockingOn")}</button><button role="switch" aria-checked={preferences.preferences.hideUntagged} disabled={preferences.preferences.paused} data-tv-focus="hide-untagged" onClick={()=>preferences.setHideUntagged(!preferences.preferences.hideUntagged)}>{preferences.preferences.hideUntagged?tr("tv.hideUntaggedContentOn"):tr("tv.hideUntaggedContentOff")}</button></div><p>{tr("tv.blockTagsFromMoreOnA")}</p><div className="tv-tags" data-tv-region="blocked-tags" data-tv-columns="3">{preferences.preferences.blockedTags.map(tag=><button key={tag} data-tv-focus={`blocked-${tag}`} onClick={()=>preferences.unblockTag(tag)}>{tr("tv.unblock",tag)}</button>)}</div></>}
      {group==="手机同步"&&<>
        <TvLanPushPanel
          compact
          onImported={()=>{refreshSources();refreshPeers();}}
          onMessage={setMessage}
        />
        <h3>{tr("tv.pairedDevices")}</h3>
        {!peers.length ? (
          <p>{tr("tv.afterPairingOnceYourPhoneCan")}</p>
        ) : (
          <div data-tv-region="peer-list" data-tv-columns="1">
            {peers.map(peer=><div key={peer.pairId} className="tv-setting-row">
              <span>{peer.name} <small>({[peer.lastIp, formatSyncTime(peer.lastSyncedAt)].filter(Boolean).join(" · ")})</small></span>
              <button data-tv-focus={`peer-rm-${peer.pairId}`} disabled={busy} onClick={()=>void run(async()=>{setPeers(await api.tvPeerRemove(peer.pairId));},tr("tv.unpaired"))}>{tr("tv.unpair")}</button>
            </div>)}
          </div>
        )}
      </>}
      {group==="视频源"&&<>
        <p>{tr("tv.sourcesInstalledActive",sources?.sources.length??0,sources?.activeSourceId?(sources.sources.find(s=>s.id===sources.activeSourceId)?.name||sources.activeSourceId):tr("common.notSet"))}</p>
        <div className="tv-options" data-tv-region={managingSources?"source-batch-actions":"source-actions"}>
          {managingSources?(
            <>
              <button key="sel-all" data-tv-focus="src-sel-all" disabled={busy} onClick={()=>setSelectedSourceIds(new Set((sources?.sources||[]).map(s=>s.id)))}>{tr("common.selectAll")}</button>
              <button key="sel-inactive" data-tv-focus="src-sel-inactive" disabled={busy} onClick={()=>setSelectedSourceIds(new Set((sources?.sources||[]).filter(s=>!s.active).map(s=>s.id)))}>{tr("source.inactive")}</button>
              <button key="sel-clear" data-tv-focus="src-sel-clear" disabled={busy} onClick={()=>setSelectedSourceIds(new Set())}>{tr("common.clear")}</button>
              <button key="rm-batch" className="tv-danger-btn" data-tv-focus="src-rm-batch" disabled={busy||selectedSourceIds.size===0} onClick={()=>setBatchRemoveConfirm(true)}>{tr("tv.remove",selectedSourceIds.size)}</button>
            </>
          ):(
            <>
              <button key="go-sync" data-tv-focus="src-go-sync" onClick={()=>{setMessage("");setGroup("手机同步");}}>{tr("tv.scanQrToImport")}</button>
              {!(sources?.sources||[]).some(s=>isDemoOfflineSource(s))&&(
                <button key="try-demo" data-tv-focus="src-try-demo" disabled={busy} onClick={()=>void run(async()=>{await api.sourceImport(buildDemoOfflinePackageJson(),true);setSources(await api.sourceState());window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));},tr("source.offlineDemoSourceEnabled"))}>{tr("source.tryOfflineDemoSource")}</button>
              )}
            </>
          )}
          {(managingSources||(sources?.sources.length??0)>=2)&&(
            <button key="batch-toggle" data-tv-focus="src-batch-toggle" disabled={busy} onClick={()=>{setManagingSources(v=>{if(v)setSelectedSourceIds(new Set());return !v;});}}>{managingSources?tr("common.done"):tr("common.batchManage")}</button>
          )}
        </div>
        <div className="tv-source-list" data-tv-region={managingSources?"source-batch-list":undefined} data-tv-columns={managingSources?"1":undefined}>
          {(sources?.sources||[]).map(src=>managingSources?(
            <button
              key={src.id}
              className="tv-source-pick"
              role="checkbox"
              aria-checked={selectedSourceIds.has(src.id)}
              data-tv-focus={`src-pick-${src.id}`}
              disabled={busy}
              onClick={()=>setSelectedSourceIds(prev=>{const next=new Set(prev);if(next.has(src.id))next.delete(src.id);else next.add(src.id);return next;})}
            >
              <span className="tv-source-name">{src.name}</span>
              <span className="tv-source-meta">v{src.version}{src.active?` · ${tr("common.active")}`:""}</span>
            </button>
          ):(
            <div key={src.id} className={`tv-source-card${src.active?" is-active":""}`}>
              <div className="tv-source-head">
                <span className="tv-source-name">{src.name}</span>
                <span className="tv-source-ver">v{src.version}</span>
                {isDemoOfflineSource(src)&&<span className="tv-badge">{tr("common.demo")}</span>}
                {src.active&&<span className="tv-badge">{tr("common.active")}</span>}
              </div>
              <div className="tv-source-actions-row" data-tv-region={`source-row-${src.id}`}>
                {src.active
                  ?<button data-tv-focus={`src-off-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{setSources(await api.sourceActivate(null));window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));},tr("source.disabled"))}>{tr("common.disable")}</button>
                  :<button data-tv-focus={`src-act-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{setSources(await api.sourceActivate(src.id));window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));},tr("tv.enabled",src.name))}>{tr("common.enable")}</button>}
                <button data-tv-focus={`src-test-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{const r=await api.sourceTest(src.id);setMessage(r.ok?tr("source.okMsItems",r.ms,r.itemCount):tr("tv.testFailed",r.error?classifyApiError(r.error).message:tr("common.failed")));},"")}>{tr("source.test")}</button>
                {src.updateUrls.length>0&&<button data-tv-focus={`src-upd-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{const r=await api.sourceCheckUpdate(src.id);setSources(await api.sourceState());setMessage(r.updated?tr("source.updatedToV",r.toVersion):tr("source.upToDateV",r.fromVersion));},"")}>{tr("i18n.update")}</button>}
                {src.previousVersion&&<button data-tv-focus={`src-rb-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{const r=await api.sourceRollback(src.id);setSources(await api.sourceState());window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));setMessage(tr("source.rolledBackToV",r.version));},"")}>{tr("source.rollback")}</button>}
                <button className="tv-danger-btn" data-tv-focus={`src-rm-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{setSources(await api.sourceRemove(src.id));window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));},tr("common.removed"))}>{tr("common.remove")}</button>
              </div>
            </div>
          ))}
        </div>
      </>}
      {group==="线路"&&allowLines&&<><p>{tr("network.current",lines?(hostOf(lines.base)||tr("common.notSet")):tr("tv.loading2"))}</p><div data-tv-region="line-options" data-tv-columns="1"><button disabled={busy} role="switch" aria-checked={auto} data-tv-focus="auto-line" onClick={()=>void run(async()=>{await setAutoLine(!auto);setAuto(!auto);})}>{auto?tr("tv.autoLineSelectionOn"):tr("tv.autoLineSelectionOff")}</button><button data-tv-focus="pick-line" disabled={busy||!auto} onClick={()=>void run(async()=>{await pickLine("tv-settings",true);setLines(await api.lineState());})}>{tr("tv.recheckAvailableLines")}</button>{mirrorError&&<p role="status">{mirrorError}</p>}<button data-tv-focus="refresh-mirrors" disabled={busy} onClick={()=>void run(readMirrors,tr("tv.mirrorLinesUpdated"))}>{tr("tv.refreshMirrorLines")}</button>{availableLines.map(line=><button key={line.url} data-tv-focus={`line-${line.url}`} role="radio" aria-checked={lines?.base===line.url} disabled={busy} onClick={()=>void run(async()=>{await setAutoLine(false);setAuto(false);await api.lineSet(line.url);window.dispatchEvent(new Event("hg:line-changed"));setLines(await api.lineState());})}>{line.name||hostOf(line.url)}</button>)}</div></>}
      {group==="网络"&&<><p>{tr("tv.useTheTvSystemProxyOr")}</p><div data-tv-region="proxy-options" data-tv-columns="1">{(["system","off"] as const).map(mode=><button key={mode} disabled={busy} role="radio" aria-checked={proxy?.mode===mode} data-tv-focus={`proxy-${mode}`} onClick={()=>void run(async()=>{setProxy(await api.proxySet(mode,""));window.dispatchEvent(new Event("hg:proxy-changed"));})}>{mode==="system"?tr("tv.followSystemProxy"):tr("common.direct")}</button>)}</div></>}
      {group==="缓存"&&<>
        <p>{cacheInfo&&cacheInfo.usedBytes>0
          ?(cacheLimitMb===0
            ?tr("tv.cachedLimitUnlimitedNoAutomatic",formatCacheBytes(cacheInfo.usedBytes))
            :tr("tv.cachedLimitOlderCacheEvicted",formatCacheBytes(cacheInfo.usedBytes),formatLimit(cacheLimitMb)))
          :(cacheLimitMb===0
            ?tr("tv.noCacheUsedLimitUnlimitedNo")
            :tr("tv.noCacheUsedLimitOlderCache",formatLimit(cacheLimitMb)))}</p>
        <h3>{tr("settings.cacheLimit")}</h3>
        <div className="tv-options" data-tv-region="cache-limit">
          {CACHE_LIMIT_TIERS.map(mb=><button key={mb} role="radio" aria-checked={cacheLimitMb===mb} data-tv-focus={`cache-limit-${mb}`} disabled={busy} onClick={()=>void run(async()=>{setCacheInfo(await api.setCacheLimit(mb));},mb===0?tr("settings.cacheLimitSetToUnlimited"):tr("settings.cacheLimitSetTo",formatLimit(mb)))}>{formatLimit(mb)}</button>)}
        </div>
        <button data-tv-focus="clear-cache" disabled={busy} onClick={()=>void run(async()=>{const res=await api.clearCache();resetCachedTvUpdate();await refreshCache();setMessage(res.freedBytes&&res.freedBytes>0?tr("tv.cacheClearedFreedLibraryAndPreferences",formatCacheBytes(res.freedBytes)):tr("tv.cacheClearedLibraryAndPreferencesKept"));},"")}>{tr("settings.clearCache")}</button>
      </>}
      {group==="日志"&&<>
        <p>
          {playbackLog.usedBytes>0
            ?(logUnlimited
              ?tr("settings.usingUnlimited",formatLogSize(playbackLog.usedBytes))
              :tr("settings.usingOf",formatLogSize(playbackLog.usedBytes),formatLimit(logLimitMb)))
            :(logUnlimited
              ?tr("settings.noLogUsageUnlimited")
              :tr("settings.noLogUsageLimit",formatLimit(logLimitMb)))}
          {" · "}
          {logUnlimited
            ?tr("settings.noLogSizeCapBestWhen")
            :tr("settings.olderLogsRotateAutomaticallyPast",formatLimit(logLimitMb))}
        </p>
        {playbackLog.error&&<p role="alert" className="tv-lan-error">{trDynamic(playbackLog.error)}</p>}
        <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="log-toggle">
          <div className="tv-pref-toggle-copy">
            <h3 id="tv-log-enabled-label">{tr("settings.playbackDiagnosticLog")}</h3>
            <p>{tr("settings.versionPlatformActiveLineAndPlayback")}</p>
          </div>
          <button
            role="switch"
            aria-labelledby="tv-log-enabled-label"
            aria-checked={playbackLog.enabled}
            data-tv-focus="log-enabled"
            disabled={busy||!playbackLog.ready||playbackLog.pending}
            onClick={()=>void run(
              async()=>{await setPlaybackLog(!playbackLog.enabled);},
              !playbackLog.enabled?tr("settings.playbackDiagnosticsEnabledPlease"):tr("settings.playbackDiagnosticsDisabledExisting"),
            )}
          >{playbackLog.enabled?tr("common.enabled"):tr("common.disabled")}</button>
        </div>
        <h3>{tr("settings.logLimit")}</h3>
        <div className="tv-options" data-tv-region="log-limit" role="radiogroup" aria-label={tr("settings.logLimit")}>
          {LOG_LIMIT_TIERS.map(mb=>(
            <button
              key={mb}
              role="radio"
              aria-checked={logLimitMb===mb}
              data-tv-focus={`log-limit-${mb}`}
              disabled={busy||!playbackLog.ready||playbackLog.pending}
              onClick={()=>void run(
                async()=>{await setPlaybackLogLimit(mb);},
                mb===0?tr("settings.logLimitSetToUnlimited"):tr("settings.logLimitSetTo",formatLimit(mb)),
              )}
            >{formatLimit(mb)}</button>
          ))}
        </div>
        <button
          data-tv-focus="clear-log"
          disabled={busy||!playbackLog.ready||playbackLog.pending}
          onClick={()=>void run(async()=>{
            const res=await clearPlaybackLog();
            setMessage(res.freedBytes>0?tr("settings.logsClearedFreed",formatLogSize(res.freedBytes)):tr("settings.logsCleared"));
          },"")}
        >{tr("settings.clearLogs")}</button>
        {playbackLog.path&&<p style={{wordBreak:"break-all"}}>{tr("tv.logPath",playbackLog.path)}</p>}
      </>}
      {group==="关于"&&<><div className="tv-about-head" style={{display:"flex",alignItems:"center",gap:12,marginBottom:8}}><Logo size={40}/><h3>HGhubX TV {APP_VERSION}</h3></div>
        {showUpdateCard&&<div className="tv-update-card">
          {updater.status==="up-to-date"&&<p>{tr("tv.youreUpToDateV",updater.info?.latest||APP_VERSION)}</p>}
          {(updater.status==="available"||updater.status==="downloaded")&&updater.info&&<>
            <p className="tv-update-title">{tr("common.newVersionV",updater.info.latest)}{apkSize?` · ${apkSize}`:""}{updater.info.asset?.name?`（${updater.info.asset.name}）`:tr("tv.noCompatibleApkForThisDevice")}</p>
            {notes.length>0&&<ul className="tv-update-notes">{notes.map((line,idx)=><li key={idx}>{line}</li>)}</ul>}
          </>}
          {updater.status==="downloading"&&<>
            <p className="tv-update-title">{progressText}</p>
            <div className="tv-update-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={prog?.percent??0}><div className="tv-update-bar-fill" style={{width:`${Math.max(4,prog?.percent??4)}%`}}/></div>
          </>}
          {updater.installerMessage&&<p className="tv-update-hint">{trDynamic(updater.installerMessage)}</p>}
          {updater.error&&<p className="tv-update-error" role="alert">{trDynamic(updater.error)}</p>}
        </div>}
        <div className="tv-options" data-tv-region="about-actions">
          <button className="tv-update-primary" data-tv-focus="update-action" disabled={updater.status==="checking"} onClick={onPrimaryUpdate}>{primaryUpdateLabel}</button>
          {(updater.status==="available"||updater.status==="downloaded")&&<button data-tv-focus="update-recheck" onClick={()=>void checkTvUpdate(true)}>{tr("tv.checkAgain")}</button>}
          <button data-tv-focus="read-agreement" onClick={()=>setAgreement(true)}>{tr("tv.usageAgreement")}</button>
        </div>
      </>}
    </section></div>
    {agreement&&<TvModal id="about-agreement" title={tr("agreement.title")} onClose={()=>setAgreement(false)}><div data-tv-focus="about-agreement-text" data-tv-scroll tabIndex={0} className="tv-agreement-review"><UsageAgreementText/></div></TvModal>}{pinModal&&<TvPinSettingsModal mode={pinModal} onClose={()=>setPinModal(null)} onDone={msg=>{setPinModal(null);setMessage(msg);}}/>}{batchRemoveConfirm&&<TvModal id="tv-batch-remove-sources" title={tr("tv.removeVideoSources",selectedSourceIds.size)} hideClose compact onClose={()=>{if(!busy)setBatchRemoveConfirm(false);}}><p>{tr("tv.selectedSourcesWillBeUninstalledFrom")}</p><div className="tv-options" data-tv-region="batch-remove-confirm"><button data-tv-initial="" data-tv-focus="batch-remove-cancel" disabled={busy} onClick={()=>setBatchRemoveConfirm(false)}>{tr("common.cancel")}</button><button className="tv-danger-btn" data-tv-focus="batch-remove-ok" disabled={busy} onClick={()=>void run(async()=>{const ids=(sources?.sources||[]).filter(s=>selectedSourceIds.has(s.id)).map(s=>s.id);if(!ids.length){setBatchRemoveConfirm(false);return;}let next;try{next=await api.sourceRemoveMany(ids);}catch(e){setBatchRemoveConfirm(false);throw e;}setSources(next);setSelectedSourceIds(new Set());setManagingSources(false);setBatchRemoveConfirm(false);window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));},tr("source.removedVideoSources",selectedSourceIds.size))}>{tr("common.remove2")}</button></div></TvModal>}</>;
}
