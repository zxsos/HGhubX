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
  useLocaleCatalog,
  type DownloadTaskState,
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
  N_("播放偏好"),
  N_("画面边距"),
  N_("语言"),
  N_("启动密码"),
  N_("标签屏蔽"),
  N_("手机同步"),
  N_("视频源"),
  N_("线路"),
  N_("网络"),
  N_("缓存"),
  N_("日志"),
  N_("关于"),
] as const;
type SettingsGroup = (typeof groups)[number];
const isSettingsGroup = (value: string, list: readonly SettingsGroup[]): value is SettingsGroup =>
  (list as readonly string[]).includes(value);
const CACHE_LIMIT_TIERS = [128, 256, 512, 1024, 0] as const;
const formatLimit = (mb: number) => mb === 0 ? tr("无上限") : mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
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
  if (diff < 60) return tr("刚刚同步");
  if (diff < 3600) return tr("{0} 分钟前同步", Math.floor(diff / 60));
  if (diff < 86400) return tr("{0} 小时前同步", Math.floor(diff / 3600));
  return tr("{0} 天前同步", Math.floor(diff / 86400));
}

function isPackDownloading(task?: DownloadTaskState): boolean {
  return Boolean(task && task.phase !== "error" && task.phase !== "ready");
}

function formatTvPackPhase(task: DownloadTaskState): string {
  if (task.phase === "connecting") return tr("连接中…");
  if (task.phase === "verifying") return tr("校验中…");
  if (task.phase === "saving") return tr("保存中…");
  if (task.percent !== null) return `${task.percent}%`;
  return tr("下载中…");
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
  const run=async(action:()=>Promise<unknown>,success=tr("已保存"))=>{if(operation.current)return;operation.current=true;setBusy(true);setMessage("");try{await action();if(success)setMessage(success);}catch(e){setMessage(e instanceof Error&&e.message?tr(e.message):String(e));}finally{operation.current=false;setBusy(false);}};
  const availableLines=[...new Map([...(lines?.fixed||[]),...mirrors].map(line=>[line.url,line])).values()];
  const hasUpdate=Boolean(updater.info?.has_update);
  const apkSize=formatApkSize(updater.info?.asset?.size);
  const notes=summarizeReleaseNotes(updater.info?.notes);
  const prog=updater.progress;
  const sizeDetail=prog?.downloaded?` · ${formatApkSize(prog.downloaded)}${prog.total?` / ${formatApkSize(prog.total)}`:""}`:"";
  const progressText=prog
    ?prog.phase==="connecting"
      ?tr("正在连接下载源…")
      :prog.phase==="verifying"
        ?tr("正在验证更新包…")
        :prog.percent!=null
          ?`${tr("正在下载更新包 {0}%",prog.percent)}${sizeDetail}`
          :`${tr("正在下载更新包")}${sizeDetail}`
    :"";
  const showUpdateCard=updater.status==="up-to-date"||updater.status==="available"||updater.status==="downloaded"
    ||updater.status==="downloading"||!!updater.installerMessage||!!updater.error;
  const primaryUpdateLabel=updater.status==="checking"?tr("正在检查更新…")
    :updater.status==="downloading"?tr("取消下载")
    :updater.status==="downloaded"?(updater.info?.latest?tr("安装已下载更新 v{0}",updater.info.latest):tr("安装已下载更新"))
    :updater.status==="available"&&updater.info?.asset?.url?tr("一键更新至 v{0}",updater.info.latest)
    :tr("检查更新");
  const onPrimaryUpdate=()=>{
    if(updater.status==="downloading"){cancelTvUpdateDownload();return;}
    if(updater.status==="downloaded"){installCachedTvUpdate();return;}
    if(updater.status==="available"&&updater.info?.asset?.url){void downloadAndInstallTvUpdate();return;}
    void checkTvUpdate(true);
  };
  return <><header className="tv-page-heading"><h1>{tr("设置")}</h1></header><div className="tv-settings">
    <div className="tv-settings-groups" data-tv-region="settings-groups" data-tv-columns="1">{visibleGroups.map(name=><button data-tv-focus={`settings-${name}`} aria-pressed={group===name} key={name} onClick={()=>{setGroup(name);setMessage("");}}>{tr(name)}{name==="关于"&&hasUpdate&&<span className="tv-badge">{tr("新版")}</span>}</button>)}</div>
    <section className="tv-settings-options"><h2>{tr(group)}</h2><p role="status">{busy?tr("正在应用…"):message||preferences.storageError}</p>
      {group==="播放偏好"&&<>
        <div className="tv-pref-card tv-pref-toggle-row">
          <h3>{tr("默认倍速")}</h3>
          <div className="tv-options" data-tv-region="default-rate">{[0.75,1,1.25,1.5,2].map(rate=><button role="radio" aria-checked={playback.rate===rate} data-tv-focus={`rate-${rate}`} key={rate} onClick={()=>{try{setPlaybackPreferences({rate});}catch(e){setMessage(String(e));}}}>{rate}×</button>)}</div>
        </div>
        <div className="tv-pref-card tv-pref-toggle-row">
          <h3>{tr("默认清晰度")}</h3>
          <div className="tv-options" data-tv-region="default-quality">{(["main","hevc"] as const).map(quality=><button key={quality} role="radio" aria-checked={playback.quality===quality} data-tv-focus={`quality-${quality}`} onClick={()=>{try{setPlaybackPreferences({quality});}catch(e){setMessage(String(e));}}}>{quality==="main"?tr("标准"):tr("高清 HEVC（如有）")}</button>)}</div>
        </div>
        {isPictureEnhanceSupported() && <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="picture-enhancement-toggle">
          <h3 id="tv-picture-enhancement-label">{tr("画面增强")}</h3>
          <button
            role="switch"
            aria-labelledby="tv-picture-enhancement-label"
            aria-checked={playback.pictureEnhancement}
            data-tv-focus="picture-enhancement"
            onClick={() => {
              try { setPlaybackPreferences({ pictureEnhancement: !playback.pictureEnhancement }); }
              catch (error) { setMessage(String(error)); }
            }}
          >{playback.pictureEnhancement ? tr("已开启") : tr("已关闭")}</button>
        </div>}
        <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="autoplay-toggle">
          <div className="tv-pref-toggle-copy">
            <h3>{tr("作品内自动续集")}</h3>
            <p>{tr("当前集播放完成后自动连播下一集")}</p>
          </div>
          <button role="switch" aria-checked={playback.autoplayNext} data-tv-focus="autoplay-next" onClick={()=>{try{setPlaybackPreferences({autoplayNext:!playback.autoplayNext});}catch(e){setMessage(String(e));}}}>{playback.autoplayNext?tr("已开启"):tr("已关闭")}</button>
        </div>
        <div className="tv-pref-card">
          <div className="tv-pref-head"><h3>{tr("跳过片头")}</h3><span className="tv-pref-hint">{tr("开播自动跳过（续播或短片时不生效）")}</span><span className="tv-pref-value">{playback.skipIntroSecs>0?tr("{0}秒",playback.skipIntroSecs):tr("已关闭")}</span></div>
          <div className="tv-options" data-tv-region="skip-intro-preset">
            {([0,30,60,90,120] as const).map(secs=><button key={secs} role="radio" aria-checked={playback.skipIntroSecs===secs} data-tv-focus={`skip-intro-${secs}`} onClick={()=>{try{setPlaybackPreferences({skipIntroSecs:secs});}catch(e){setMessage(String(e));}}}>{secs===0?tr("关"):tr("{0}秒",secs)}</button>)}
            <span className="tv-pref-step-divider" aria-hidden="true" />
            <button data-tv-focus="skip-intro-minus" disabled={playback.skipIntroSecs<=0} aria-label={tr("减少跳过片头秒数")} onClick={()=>{try{setPlaybackPreferences({skipIntroSecs:Math.max(0,playback.skipIntroSecs-5)});}catch(e){setMessage(String(e));}}}>{tr("−5秒")}</button>
            <button data-tv-focus="skip-intro-plus" disabled={playback.skipIntroSecs>=600} aria-label={tr("增加跳过片头秒数")} onClick={()=>{try{setPlaybackPreferences({skipIntroSecs:Math.min(600,playback.skipIntroSecs+5)});}catch(e){setMessage(String(e));}}}>{tr("＋5秒")}</button>
          </div>
        </div>
        <div className="tv-pref-card">
          <div className="tv-pref-head"><h3>{tr("跳过片尾")}</h3><span className="tv-pref-hint">{playback.autoplayNext?tr("距结尾自动切下一集（无下集时不中断）"):tr("需先开启上方“作品内自动续集”才会生效")}</span><span className="tv-pref-value">{playback.skipOutroSecs>0?(playback.autoplayNext?tr("剩 {0}秒切下集",playback.skipOutroSecs):tr("{0}秒 · 需开启自动续集",playback.skipOutroSecs)):tr("已关闭")}</span></div>
          <div className="tv-options" data-tv-region="skip-outro-preset">
            {([0,30,60,90,120] as const).map(secs=><button key={secs} role="radio" aria-checked={playback.skipOutroSecs===secs} data-tv-focus={`skip-outro-${secs}`} onClick={()=>{try{setPlaybackPreferences({skipOutroSecs:secs});}catch(e){setMessage(String(e));}}}>{secs===0?tr("关"):tr("{0}秒",secs)}</button>)}
            <span className="tv-pref-step-divider" aria-hidden="true" />
            <button data-tv-focus="skip-outro-minus" disabled={playback.skipOutroSecs<=0} aria-label={tr("减少跳过片尾秒数")} onClick={()=>{try{setPlaybackPreferences({skipOutroSecs:Math.max(0,playback.skipOutroSecs-5)});}catch(e){setMessage(String(e));}}}>{tr("−5秒")}</button>
            <button data-tv-focus="skip-outro-plus" disabled={playback.skipOutroSecs>=600} aria-label={tr("增加跳过片尾秒数")} onClick={()=>{try{setPlaybackPreferences({skipOutroSecs:Math.min(600,playback.skipOutroSecs+5)});}catch(e){setMessage(String(e));}}}>{tr("＋5秒")}</button>
          </div>
        </div>
        <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="oled-guard-toggle">
          <div className="tv-pref-toggle-copy">
            <h3>{tr("OLED 防烧屏")}</h3>
          </div>
          <button role="switch" aria-checked={playback.oledGuard} data-tv-focus="oled-guard" onClick={()=>{try{setPlaybackPreferences({oledGuard:!playback.oledGuard});}catch(e){setMessage(String(e));}}}>{playback.oledGuard?tr("已开启"):tr("已关闭")}</button>
        </div>
      </>}
      {group==="画面边距"&&<><p>{tr("背景和视频始终铺满屏幕。边距只作用于文字与控件。")}</p>{([["horizontal",N_("左右")],["top",N_("顶部")],["bottom",N_("底部")]] as const).map(([key,label])=>{const labelText=tr(label);return <div className="tv-setting-row" data-tv-region={`margin-${key}`} key={key}><span>{labelText} {display[key]}%</span><button data-tv-focus={`margin-${key}-minus`} disabled={display[key]<=0} aria-label={tr("减少{0}边距",labelText)} onClick={()=>{if(!setTvDisplay({...display,[key]:display[key]-1}))setMessage(tr("边距已生效，保存失败，请重试"));}}>−</button><button data-tv-focus={`margin-${key}-plus`} disabled={display[key]>=12} aria-label={tr("增加{0}边距",labelText)} onClick={()=>{if(!setTvDisplay({...display,[key]:display[key]+1}))setMessage(tr("边距已生效，保存失败，请重试"));}}>＋</button></div>;})}<button data-tv-focus="margin-reset" onClick={()=>{if(!setTvDisplay({horizontal:3,top:3,bottom:3}))setMessage(tr("边距已生效，保存失败，请重试"));}}>{tr("恢复 3% 边距")}</button></>}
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
                    ? tr("正在恢复语言（{0}）…", formatLocaleOptionSummary(missingMeta))
                    : tr("上次使用的语言（{0}）尚未安装", formatLocaleOptionSummary(missingMeta))}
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
                        if (!ok) setMessage(tr("语言包下载失败"));
                      });
                    }}
                  >{tr("恢复语言")}</button>
                </div>
              )}
            </div>
          )}
          <h3>{tr("内置语言")}</h3>
          <div className="tv-options" role="radiogroup" aria-label={tr("内置语言")} data-tv-region="locale-builtin">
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
                      .catch((e) => setMessage(e instanceof Error && e.message ? tr(e.message) : tr("语言包加载失败")))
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
              <h3>{tr("已下载社区语言包")}</h3>
              <div className="tv-source-list" role="radiogroup" aria-label={tr("已下载社区语言包")}>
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
                        {typeof item.coverage === "number" && item.coverage < 100 && <span className="tv-source-ver">{tr("覆盖率 {0}%", item.coverage)}</span>}
                        {active && <span className="tv-badge">{tr("使用中")}</span>}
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
                              .catch((e) => setMessage(e instanceof Error && e.message ? tr(e.message) : tr("语言包加载失败")))
                              .finally(() => setLocaleBusy(false));
                          }}
                        >
                          {active ? tr("使用中") : tr("使用")}
                        </button>
                        {hasUpdate && (
                          <button
                            data-tv-focus={`locale-upd-${item.code}`}
                            disabled={localeBusy || downloading}
                            onClick={() => {
                              setMessage("");
                              void downloadAndApplyLocale(item.code).then((ok) => {
                                if (!ok) setMessage(tr("语言包下载失败"));
                              });
                            }}
                          >
                            {downloading && task ? formatTvPackPhase(task) : tr("更新")}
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
                              .then(() => setMessage(tr("已移除")))
                              .catch((e) => setMessage(e instanceof Error && e.message ? tr(e.message) : tr("移除失败")))
                              .finally(() => setLocaleBusy(false));
                          }}
                        >
                          {tr("移除")}
                        </button>
                      </div>
                      {downloading && task && (
                        <div className="tv-update-bar" style={{ flexBasis: "100%" }} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={task.percent ?? 0}>
                          <div className="tv-update-bar-fill" style={{ width: `${Math.max(4, task.percent ?? 20)}%` }} />
                        </div>
                      )}
                      {task?.phase === "error" && (
                        <p role="alert" className="tv-lan-error" style={{ flexBasis: "100%" }}>{task.error || tr("语言包下载失败")}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
          <h3>{tr("更多官方语言包")}</h3>
          <div className="tv-options" data-tv-region="locale-actions">
            <button
              data-tv-focus="locale-refresh"
              disabled={localeCatalog.registryStatus === "loading"}
              onClick={() => { setMessage(""); void refreshLocaleRegistry(true); }}
            >
              {localeCatalog.registryStatus === "loading" ? tr("正在获取语言列表…") : tr("刷新语言列表")}
            </button>
          </div>
          {localeCatalog.registryStatus === "loading" && !localeCatalog.registry && (
            <p>{tr("正在获取语言列表…")}</p>
          )}
          {localeCatalog.registryStatus === "error" && (
            <>
              <p role="alert" className="tv-lan-error">{localeCatalog.registryError || tr("获取语言列表失败")}</p>
              <div className="tv-options" data-tv-region="locale-retry">
                <button data-tv-focus="locale-retry" onClick={() => { setMessage(""); void refreshLocaleRegistry(true); }}>{tr("重试")}</button>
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
                      {pack.coverage < 100 && <span className="tv-source-ver">{tr("覆盖率 {0}%", pack.coverage)}</span>}
                      {localeCatalog.recommendedLocale === pack.locale && <span className="tv-badge">{tr("推荐")}</span>}
                    </div>
                    <div className="tv-source-actions-row" data-tv-region={`locale-row-${pack.locale}`}>
                      <button
                        data-tv-focus={`locale-${pack.locale}`}
                        disabled={downloading}
                        onClick={() => {
                          setMessage("");
                          void downloadAndApplyLocale(pack.locale).then((ok) => {
                            if (!ok) setMessage(tr("语言包下载失败"));
                          });
                        }}
                      >
                        {downloading && task ? formatTvPackPhase(task) : task?.phase === "error" ? tr("重试") : tr("下载")}
                      </button>
                    </div>
                    {downloading && task && (
                      <div className="tv-update-bar" style={{ flexBasis: "100%" }} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={task.percent ?? 0}>
                        <div className="tv-update-bar-fill" style={{ width: `${Math.max(4, task.percent ?? 20)}%` }} />
                      </div>
                    )}
                    {task?.phase === "error" && (
                      <p role="alert" className="tv-lan-error" style={{ flexBasis: "100%" }}>{task.error || tr("语言包下载失败")}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {localeCatalog.registry && localeCatalog.registryStatus !== "error" && downloadable.length === 0 && (
            <p>{tr("暂无更多可下载语言包")}</p>
          )}
        </>;
      })()}
      {group==="启动密码"&&<><p>{tr("开启后，每次打开软件都需输入 4 位数字 PIN 码后才能进入。")}</p><div data-tv-region="pin-options" data-tv-columns="1"><button role="switch" aria-checked={pin.enabled} data-tv-focus="pin-toggle" onClick={()=>{setMessage("");setPinModal(pin.enabled?"disable":"setup");}}>{pin.enabled?tr("启动密码锁：开启"):tr("启动密码锁：关闭")}</button>{pin.enabled&&<button data-tv-focus="pin-change" onClick={()=>{setMessage("");setPinModal("change");}}>{tr("修改 4 位密码")}</button>}{pin.enabled&&<button data-tv-focus="pin-lock-now" onClick={()=>lockTvSession()}>{tr("立即锁定软件")}</button>}</div></>}
      {group==="标签屏蔽"&&<><div data-tv-region="tag-switches" data-tv-columns="1"><button role="switch" aria-checked={!preferences.preferences.paused} data-tv-focus="block-paused" onClick={()=>preferences.setPaused(!preferences.preferences.paused)}>{preferences.preferences.paused?tr("内容屏蔽：关闭"):tr("内容屏蔽：开启")}</button><button role="switch" aria-checked={preferences.preferences.hideUntagged} disabled={preferences.preferences.paused} data-tv-focus="hide-untagged" onClick={()=>preferences.setHideUntagged(!preferences.preferences.hideUntagged)}>{preferences.preferences.hideUntagged?tr("隐藏无标签内容：开启"):tr("隐藏无标签内容：关闭")}</button></div><p>{tr("在作品详情的“更多”中选择标签屏蔽。选择下方标签可以解除。")}</p><div className="tv-tags" data-tv-region="blocked-tags" data-tv-columns="3">{preferences.preferences.blockedTags.map(tag=><button key={tag} data-tv-focus={`blocked-${tag}`} onClick={()=>preferences.unblockTag(tag)}>{tr("解除：{0}",tag)}</button>)}</div></>}
      {group==="手机同步"&&<>
        <TvLanPushPanel
          compact
          onImported={()=>{refreshSources();refreshPeers();}}
          onMessage={setMessage}
        />
        <h3>{tr("已配对设备")}</h3>
        {!peers.length ? (
          <p>{tr("配对一次后，手机同 Wi-Fi 下无需再扫码，可随时双向同步收藏与进度。")}</p>
        ) : (
          <div data-tv-region="peer-list" data-tv-columns="1">
            {peers.map(peer=><div key={peer.pairId} className="tv-setting-row">
              <span>{peer.name} <small>({[peer.lastIp, formatSyncTime(peer.lastSyncedAt)].filter(Boolean).join(" · ")})</small></span>
              <button data-tv-focus={`peer-rm-${peer.pairId}`} disabled={busy} onClick={()=>void run(async()=>{setPeers(await api.tvPeerRemove(peer.pairId));},tr("已解除配对"))}>{tr("解除配对")}</button>
            </div>)}
          </div>
        )}
      </>}
      {group==="视频源"&&<>
        <p>{tr("已安装 {0} 个视频源 · 当前：{1}",sources?.sources.length??0,sources?.activeSourceId?(sources.sources.find(s=>s.id===sources.activeSourceId)?.name||sources.activeSourceId):tr("未设置"))}</p>
        <div className="tv-options" data-tv-region={managingSources?"source-batch-actions":"source-actions"}>
          {managingSources?(
            <>
              <button key="sel-all" data-tv-focus="src-sel-all" disabled={busy} onClick={()=>setSelectedSourceIds(new Set((sources?.sources||[]).map(s=>s.id)))}>{tr("全选")}</button>
              <button key="sel-inactive" data-tv-focus="src-sel-inactive" disabled={busy} onClick={()=>setSelectedSourceIds(new Set((sources?.sources||[]).filter(s=>!s.active).map(s=>s.id)))}>{tr("仅未启用")}</button>
              <button key="sel-clear" data-tv-focus="src-sel-clear" disabled={busy} onClick={()=>setSelectedSourceIds(new Set())}>{tr("清空")}</button>
              <button key="rm-batch" className="tv-danger-btn" data-tv-focus="src-rm-batch" disabled={busy||selectedSourceIds.size===0} onClick={()=>setBatchRemoveConfirm(true)}>{tr("移除 {0} 项",selectedSourceIds.size)}</button>
            </>
          ):(
            <>
              <button key="go-sync" data-tv-focus="src-go-sync" onClick={()=>{setMessage("");setGroup("手机同步");}}>{tr("手机扫码导入")}</button>
              {!(sources?.sources||[]).some(s=>isDemoOfflineSource(s))&&(
                <button key="try-demo" data-tv-focus="src-try-demo" disabled={busy} onClick={()=>void run(async()=>{await api.sourceImport(buildDemoOfflinePackageJson(),true);setSources(await api.sourceState());window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));},tr("已启用离线示例源"))}>{tr("试用离线示例源")}</button>
              )}
            </>
          )}
          {(managingSources||(sources?.sources.length??0)>=2)&&(
            <button key="batch-toggle" data-tv-focus="src-batch-toggle" disabled={busy} onClick={()=>{setManagingSources(v=>{if(v)setSelectedSourceIds(new Set());return !v;});}}>{managingSources?tr("完成"):tr("批量管理")}</button>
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
              <span className="tv-source-meta">v{src.version}{src.active?` · ${tr("使用中")}`:""}</span>
            </button>
          ):(
            <div key={src.id} className={`tv-source-card${src.active?" is-active":""}`}>
              <div className="tv-source-head">
                <span className="tv-source-name">{src.name}</span>
                <span className="tv-source-ver">v{src.version}</span>
                {isDemoOfflineSource(src)&&<span className="tv-badge">{tr("示例")}</span>}
                {src.active&&<span className="tv-badge">{tr("使用中")}</span>}
              </div>
              <div className="tv-source-actions-row" data-tv-region={`source-row-${src.id}`}>
                {src.active
                  ?<button data-tv-focus={`src-off-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{setSources(await api.sourceActivate(null));window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));},tr("已停用"))}>{tr("停用")}</button>
                  :<button data-tv-focus={`src-act-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{setSources(await api.sourceActivate(src.id));window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));},tr("已启用 {0}",src.name))}>{tr("启用")}</button>}
                <button data-tv-focus={`src-test-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{const r=await api.sourceTest(src.id);setMessage(r.ok?tr("测试通过 · {0}ms · {1} 条",r.ms,r.itemCount):tr("测试失败：{0}",r.error?classifyApiError(r.error).message:tr("失败")));},"")}>{tr("测试")}</button>
                {src.updateUrls.length>0&&<button data-tv-focus={`src-upd-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{const r=await api.sourceCheckUpdate(src.id);setSources(await api.sourceState());setMessage(r.updated?tr("已更新至 v{0}",r.toVersion):tr("已是最新 v{0}",r.fromVersion));},"")}>{tr("更新")}</button>}
                {src.previousVersion&&<button data-tv-focus={`src-rb-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{const r=await api.sourceRollback(src.id);setSources(await api.sourceState());window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));setMessage(tr("已回滚至 v{0}",r.version));},"")}>{tr("回滚")}</button>}
                <button className="tv-danger-btn" data-tv-focus={`src-rm-${src.id}`} disabled={busy} onClick={()=>void run(async()=>{setSources(await api.sourceRemove(src.id));window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));},tr("已移除"))}>{tr("移除")}</button>
              </div>
            </div>
          ))}
        </div>
      </>}
      {group==="线路"&&allowLines&&<><p>{tr("当前：{0}",lines?(hostOf(lines.base)||tr("未设置")):tr("正在读取"))}</p><div data-tv-region="line-options" data-tv-columns="1"><button disabled={busy} role="switch" aria-checked={auto} data-tv-focus="auto-line" onClick={()=>void run(async()=>{await setAutoLine(!auto);setAuto(!auto);})}>{auto?tr("自动选线：开启"):tr("自动选线：关闭")}</button><button data-tv-focus="pick-line" disabled={busy||!auto} onClick={()=>void run(async()=>{await pickLine("tv-settings",true);setLines(await api.lineState());})}>{tr("重新检测可用线路")}</button>{mirrorError&&<p role="status">{mirrorError}</p>}<button data-tv-focus="refresh-mirrors" disabled={busy} onClick={()=>void run(readMirrors,tr("镜像线路已更新"))}>{tr("刷新镜像线路")}</button>{availableLines.map(line=><button key={line.url} data-tv-focus={`line-${line.url}`} role="radio" aria-checked={lines?.base===line.url} disabled={busy} onClick={()=>void run(async()=>{await setAutoLine(false);setAuto(false);await api.lineSet(line.url);window.dispatchEvent(new Event("hg:line-changed"));setLines(await api.lineState());})}>{line.name||hostOf(line.url)}</button>)}</div></>}
      {group==="网络"&&<><p>{tr("使用电视系统代理，或直接连接。网络设置影响当前应用。")}</p><div data-tv-region="proxy-options" data-tv-columns="1">{(["system","off"] as const).map(mode=><button key={mode} disabled={busy} role="radio" aria-checked={proxy?.mode===mode} data-tv-focus={`proxy-${mode}`} onClick={()=>void run(async()=>{setProxy(await api.proxySet(mode,""));window.dispatchEvent(new Event("hg:proxy-changed"));})}>{mode==="system"?tr("跟随系统代理"):tr("直连")}</button>)}</div></>}
      {group==="缓存"&&<>
        <p>{cacheInfo&&cacheInfo.usedBytes>0
          ?(cacheLimitMb===0
            ?tr("当前已缓存 {0} · 上限：无上限（不自动淘汰）。手动清理不会影响本地片库、同步记录与偏好设置。",formatCacheBytes(cacheInfo.usedBytes))
            :tr("当前已缓存 {0} · 上限：{1}（超出后自动淘汰较早缓存）。手动清理不会影响本地片库、同步记录与偏好设置。",formatCacheBytes(cacheInfo.usedBytes),formatLimit(cacheLimitMb)))
          :(cacheLimitMb===0
            ?tr("当前无缓存占用 · 上限：无上限（不自动淘汰）。手动清理不会影响本地片库、同步记录与偏好设置。")
            :tr("当前无缓存占用 · 上限：{0}（超出后自动淘汰较早缓存）。手动清理不会影响本地片库、同步记录与偏好设置。",formatLimit(cacheLimitMb)))}</p>
        <h3>{tr("缓存上限")}</h3>
        <div className="tv-options" data-tv-region="cache-limit">
          {CACHE_LIMIT_TIERS.map(mb=><button key={mb} role="radio" aria-checked={cacheLimitMb===mb} data-tv-focus={`cache-limit-${mb}`} disabled={busy} onClick={()=>void run(async()=>{setCacheInfo(await api.setCacheLimit(mb));},mb===0?tr("缓存上限已设为无上限"):tr("缓存上限已设为 {0}",formatLimit(mb)))}>{formatLimit(mb)}</button>)}
        </div>
        <button data-tv-focus="clear-cache" disabled={busy} onClick={()=>void run(async()=>{const res=await api.clearCache();resetCachedTvUpdate();await refreshCache();setMessage(res.freedBytes&&res.freedBytes>0?tr("缓存已清理（释放 {0}），片库和偏好已保留",formatCacheBytes(res.freedBytes)):tr("缓存已清理，片库和偏好已保留"));},"")}>{tr("清理缓存")}</button>
      </>}
      {group==="日志"&&<>
        <p>
          {playbackLog.usedBytes>0
            ?(logUnlimited
              ?tr("当前已占用 {0} · 无上限",formatLogSize(playbackLog.usedBytes))
              :tr("当前已占用 {0} / {1}",formatLogSize(playbackLog.usedBytes),formatLimit(logLimitMb)))
            :(logUnlimited
              ?tr("当前无日志占用 · 上限无上限")
              :tr("当前无日志占用 · 上限 {0}",formatLimit(logLimitMb)))}
          {" · "}
          {logUnlimited
            ?tr("当前不限制日志大小，建议空间充足时使用")
            :tr("超出 {0} 后自动轮转旧日志",formatLimit(logLimitMb))}
        </p>
        {playbackLog.error&&<p role="alert" className="tv-lan-error">{tr(playbackLog.error)}</p>}
        <div className="tv-pref-card tv-pref-toggle-row" data-tv-region="log-toggle">
          <div className="tv-pref-toggle-copy">
            <h3 id="tv-log-enabled-label">{tr("播放诊断日志")}</h3>
            <p>{tr("版本、平台、当前线路和播放失败原因始终记录；开关只额外记录拖动与缓冲细节")}</p>
          </div>
          <button
            role="switch"
            aria-labelledby="tv-log-enabled-label"
            aria-checked={playbackLog.enabled}
            data-tv-focus="log-enabled"
            disabled={busy||!playbackLog.ready||playbackLog.pending}
            onClick={()=>void run(
              async()=>{await setPlaybackLog(!playbackLog.enabled);},
              !playbackLog.enabled?tr("已开启播放诊断，请复现问题"):tr("已关闭播放诊断，已有日志保留"),
            )}
          >{playbackLog.enabled?tr("已开启"):tr("已关闭")}</button>
        </div>
        <h3>{tr("日志上限")}</h3>
        <div className="tv-options" data-tv-region="log-limit" role="radiogroup" aria-label={tr("日志上限")}>
          {LOG_LIMIT_TIERS.map(mb=>(
            <button
              key={mb}
              role="radio"
              aria-checked={logLimitMb===mb}
              data-tv-focus={`log-limit-${mb}`}
              disabled={busy||!playbackLog.ready||playbackLog.pending}
              onClick={()=>void run(
                async()=>{await setPlaybackLogLimit(mb);},
                mb===0?tr("日志上限已设为无上限"):tr("日志上限已设为 {0}",formatLimit(mb)),
              )}
            >{formatLimit(mb)}</button>
          ))}
        </div>
        <button
          data-tv-focus="clear-log"
          disabled={busy||!playbackLog.ready||playbackLog.pending}
          onClick={()=>void run(async()=>{
            const res=await clearPlaybackLog();
            setMessage(res.freedBytes>0?tr("日志已清理，释放 {0}",formatLogSize(res.freedBytes)):tr("日志已清理"));
          },"")}
        >{tr("清理日志")}</button>
        {playbackLog.path&&<p style={{wordBreak:"break-all"}}>{tr("日志路径：{0}",playbackLog.path)}</p>}
      </>}
      {group==="关于"&&<><div className="tv-about-head" style={{display:"flex",alignItems:"center",gap:12,marginBottom:8}}><Logo size={40}/><h3>HGhubX TV {APP_VERSION}</h3></div>
        {showUpdateCard&&<div className="tv-update-card">
          {updater.status==="up-to-date"&&<p>{tr("当前已是最新版本（v{0}）。",updater.info?.latest||APP_VERSION)}</p>}
          {(updater.status==="available"||updater.status==="downloaded")&&updater.info&&<>
            <p className="tv-update-title">{tr("发现新版本 v{0}",updater.info.latest)}{apkSize?` · ${apkSize}`:""}{updater.info.asset?.name?`（${updater.info.asset.name}）`:tr("（暂无适配本机架构的 APK）")}</p>
            {notes.length>0&&<ul className="tv-update-notes">{notes.map((line,idx)=><li key={idx}>{line}</li>)}</ul>}
          </>}
          {updater.status==="downloading"&&<>
            <p className="tv-update-title">{progressText}</p>
            <div className="tv-update-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={prog?.percent??0}><div className="tv-update-bar-fill" style={{width:`${Math.max(4,prog?.percent??4)}%`}}/></div>
          </>}
          {updater.installerMessage&&<p className="tv-update-hint">{tr(updater.installerMessage)}</p>}
          {updater.error&&<p className="tv-update-error" role="alert">{tr(updater.error)}</p>}
        </div>}
        <div className="tv-options" data-tv-region="about-actions">
          <button className="tv-update-primary" data-tv-focus="update-action" disabled={updater.status==="checking"} onClick={onPrimaryUpdate}>{primaryUpdateLabel}</button>
          {(updater.status==="available"||updater.status==="downloaded")&&<button data-tv-focus="update-recheck" onClick={()=>void checkTvUpdate(true)}>{tr("重新检查")}</button>}
          <button data-tv-focus="read-agreement" onClick={()=>setAgreement(true)}>{tr("查看使用协议")}</button>
        </div>
      </>}
    </section></div>
    {agreement&&<TvModal id="about-agreement" title={tr("使用协议")} onClose={()=>setAgreement(false)}><div data-tv-focus="about-agreement-text" data-tv-scroll tabIndex={0} className="tv-agreement-review"><UsageAgreementText/></div></TvModal>}{pinModal&&<TvPinSettingsModal mode={pinModal} onClose={()=>setPinModal(null)} onDone={msg=>{setPinModal(null);setMessage(msg);}}/>}{batchRemoveConfirm&&<TvModal id="tv-batch-remove-sources" title={tr("确认移除 {0} 个视频源？",selectedSourceIds.size)} hideClose compact onClose={()=>{if(!busy)setBatchRemoveConfirm(false);}}><p>{tr("移除后这些视频源将从电视端卸载；重新同步或导入同一视频源时，对应本地片库记录仍会自动关联。")}</p><div className="tv-options" data-tv-region="batch-remove-confirm"><button data-tv-initial="" data-tv-focus="batch-remove-cancel" disabled={busy} onClick={()=>setBatchRemoveConfirm(false)}>{tr("取消")}</button><button className="tv-danger-btn" data-tv-focus="batch-remove-ok" disabled={busy} onClick={()=>void run(async()=>{const ids=(sources?.sources||[]).filter(s=>selectedSourceIds.has(s.id)).map(s=>s.id);if(!ids.length){setBatchRemoveConfirm(false);return;}let next;try{next=await api.sourceRemoveMany(ids);}catch(e){setBatchRemoveConfirm(false);throw e;}setSources(next);setSelectedSourceIds(new Set());setManagingSources(false);setBatchRemoveConfirm(false);window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));},tr("已移除 {0} 个视频源",selectedSourceIds.size))}>{tr("确认移除")}</button></div></TvModal>}</>;
}
