import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../shared/api/api";
import { formatSourceImportError } from "../shared/api/errorFormat";
import { N_, tr, useLocale } from "../shared/i18n";
import { exitApp } from "../shared/lib/appLifecycle";
import { runBack } from "../shared/lib/back";
import QuickLanguageBar from "../shared/ui/QuickLanguageBar";
import { IHome, IGrid, ISearch, IStar, ISettings, Logo } from "../shared/ui/icons";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { contentKey, type TvContent } from "./model";
import { useTv } from "./TvProvider";
import { registerRemoteInterceptor, rememberFocus, restoreFocus, subscribeRemoteActivity, useRemoteScope } from "./remote";
import { indexMetadata, setCatalogPaused } from "./search/catalog";
import { saveContent } from "./library";
import { setPlaybackPreferences, usePlaybackPreferences } from "./preferences";
import { checkTvUpdate, useTvHasUpdate } from "./updater";
import { watchUpdateChecks } from "../shared/lib/updateSchedule";
import HomePage from "./HomePage";
import BrowsePage from "./BrowsePage";
import SearchPage from "./SearchPage";
import LibraryPage from "./LibraryPage";
import SettingsPage from "./SettingsPage";
import DetailPage from "./DetailPage";
import PlayerPage from "./PlayerPage";
import TvLanPushPanel from "./TvLanPushPanel";
import TvSourceSwitcher from "./TvSourceSwitcher";
import { TvModal, TvStatus } from "./ui";
import { useLongPress } from "../shared/ui/hooks/useLongPress";
import OledBurnInGuard from "../shared/ui/OledBurnInGuard";
import TvErrorBoundary from "./TvErrorBoundary";
import { usePendingDeepLink } from "../shared/lib/deepLink";
import {
  buildDemoOfflinePackageJson,
  DEMO_OFFLINE_SOURCE_ID,
  hasPlaybackCapability,
  isDemoOfflineSource,
} from "../shared/lib/demoSource";
type Tab = "home"|"browse"|"search"|"library"|"settings";
type Route = {kind:"detail";content:TvContent}|{kind:"player";content:TvContent;part:string;seconds:number};
const nav = [{id:"home",label:N_("nav.home"),Icon:IHome},{id:"browse",label:N_("tv.browse"),Icon:IGrid},{id:"search",label:N_("common.search"),Icon:ISearch},{id:"library",label:N_("tv.library"),Icon:IStar},{id:"settings",label:N_("nav.settings"),Icon:ISettings}] as const;
const registerOledWake = (onWake: () => boolean) => registerRemoteInterceptor(() => onWake());
function TvLaunchLanguageBar({ suppressed }: { suppressed: boolean }) {
  useRemoteScope({
    id: "locale-picker",
    priority: 100,
    onKey: (key) => (key === "back" ? runBack() : false),
  });
  return <QuickLanguageBar surface="tv-launch" tv suppressed={suppressed} />;
}
export default function TvApp(){
  useLocale();
  const tv=useTv(),prefs=useContentPreferences(),playback=usePlaybackPreferences(),hasUpdate=useTvHasUpdate();
  const [tab,setTab]=useState<Tab>("home"),[visited,setVisited]=useState<Tab[]>(["home"]),[stack,setStack]=useState<Route[]>([]);
  const [deepLink,clearDeepLink]=usePendingDeepLink();
  const [deepBusy,setDeepBusy]=useState(false);
  const [deepErr,setDeepErr]=useState("");
  const [demoBusy,setDemoBusy]=useState(false);
  const [demoErr,setDemoErr]=useState("");
  const [sourceSwitcherOpen,setSourceSwitcherOpen]=useState(false);
  const [settingsGroupRequest,setSettingsGroupRequest]=useState<{group:string;seq:number}|null>(null);
  const navHomeRef=useRef<HTMLButtonElement|null>(null);
  const { sourceState, activeSource, refreshSourceState } = tv;
  const sourceSwitchAvailable=sourceState!==null&&sourceState!=="unsupported";
  const needsSource=sourceState!==null&&sourceState!=="unsupported"&&!activeSource;
  const demoActive=!needsSource&&isDemoOfflineSource(activeSource);
  const allowPlayback=!activeSource||hasPlaybackCapability(activeSource.capabilities);
  const enabledNav=useMemo(()=>nav.filter(({id})=>{
    if(!activeSource)return true;
    const c=activeSource.capabilities;
    if(id==="home")return c.home;
    if(id==="browse")return Boolean(c.catalog.categories||c.catalog.rankings||c.catalog.tags||c.posts||activeSource.catalog?.channels?.some((ch)=>(ch.kind==="post"?c.posts:c.catalog.categories)));
    if(id==="search")return c.search;
    return true;
  }),[activeSource]);
  const defaultTab=enabledNav[0]?.id??"library";
  const prevSourceId=useRef<string|null>(null);
  useEffect(()=>{
    const nextId=activeSource?.id??null;
    if((prevSourceId.current!==null&&prevSourceId.current!==nextId)||needsSource){
      setStack([]);
    }
    if(prevSourceId.current!==nextId){
      setDemoErr("");
    }
    prevSourceId.current=nextId;
  },[activeSource?.id,needsSource]);
  useEffect(()=>{
    if(!enabledNav.some(item=>item.id===tab)){
      setTab(defaultTab);
      setVisited(v=>v.includes(defaultTab)?v:[...v,defaultTab]);
    }
  },[enabledNav,tab,defaultTab]);
  const current=stack[stack.length-1],playing=current?.kind==="player";
  const page=current?`${current.kind}:${contentKey(current.content)}`:tab;
  useEffect(()=>{setCatalogPaused(playing);return()=>setCatalogPaused(false);},[playing]);
  const updateReady=tv.ready&&sourceState!==null;
  useEffect(()=>{
    if(updateReady)return watchUpdateChecks(()=>checkTvUpdate(false));
  },[updateReady]);
  useEffect(()=>{
    if(!tv.ready||sourceState===null)return;
    // Clear a restored WebView scroll so the first page opens on its heading.
    const reset=()=>document.querySelectorAll<HTMLElement>(".tv-page-scroll").forEach(element=>{element.scrollTop=0;element.scrollLeft=0;});
    reset();const frame=requestAnimationFrame(reset);return()=>cancelAnimationFrame(frame);
  },[tv.ready,sourceState]);
  useEffect(()=>{restoreFocus(page);},[page,tv.ready]);
  const back=()=>{
    rememberFocus(page);
    if(stack.length){setStack(s=>s.slice(0,-1));return;}
    if(tab!==defaultTab){setTab(defaultTab);return;}
    void exitApp().catch(() => {});
  };
  useEffect(()=>{
    if(!sourceSwitchAvailable||playing)return;
    const onLongPress=(event:Event)=>{
      if(navHomeRef.current&&event.target===navHomeRef.current)setSourceSwitcherOpen(true);
    };
    document.addEventListener("tv-long-press",onLongPress);
    return()=>document.removeEventListener("tv-long-press",onLongPress);
  },[sourceSwitchAvailable,playing]);
  const homeLongPress=useLongPress({
    enabled:sourceSwitchAvailable&&!playing,
    onLongPress:()=>setSourceSwitcherOpen(true),
    allowContextMenu:true,
    allowKeyboardMenu:true,
  });
  useRemoteScope({id:"app",priority:0,onKey:key=>{
    if(key==="back"){back();return true;}
    if(key==="menu"&&!playing&&!sourceSwitcherOpen&&sourceSwitchAvailable&&document.activeElement?.getAttribute("data-tv-focus")==="nav-home"){
      setSourceSwitcherOpen(true);
      return true;
    }
  }});
  const open=(content:TvContent)=>{rememberFocus(page);setStack(s=>[...s,{kind:"detail",content}]);};
  const navigate=(next:Tab)=>{rememberFocus(page);setTab(next);setVisited(v=>v.includes(next)?v:[...v,next]);setStack([]);};
  const metadata=(content:TvContent)=>{void indexMetadata(tv.source,[content]).catch(()=>{});void saveContent(content).catch(()=>{});};
  const entry=current?tv.library.find(item=>item.key===contentKey(current.content)):undefined;
  const tryDemoOffline=async()=>{
    if(demoBusy)return;
    setDemoBusy(true);setDemoErr("");
    try{
      await api.sourceImport(buildDemoOfflinePackageJson(),true);
      window.dispatchEvent(new Event("hg:line-changed"));
      window.dispatchEvent(new Event("hg:source-changed"));
      refreshSourceState();
    }catch(e){
      setDemoErr(e instanceof Error?e.message:String(e));
    }finally{
      setDemoBusy(false);
    }
  };
  const removeDemoOffline=async()=>{
    if(demoBusy)return;
    setDemoBusy(true);setDemoErr("");
    try{
      await api.sourceRemove(DEMO_OFFLINE_SOURCE_ID);
      window.dispatchEvent(new Event("hg:line-changed"));
      window.dispatchEvent(new Event("hg:source-changed"));
      refreshSourceState();
    }catch(e){
      setDemoErr(e instanceof Error?e.message:String(e));
    }finally{
      setDemoBusy(false);
    }
  };
  const globalNotice=tv.error||prefs.storageError||(!needsSource?demoErr:"");
  if(!tv.ready||sourceState===null)return <main className="tv-boot-status"><h1>{tr("tv.preparingLocalLibrary")}</h1><TvStatus busy={!tv.error} error={tv.error} onRetry={tv.retry}/></main>;
  return <div className="tv-app">
    {!playing&&<nav className="tv-sidebar" aria-label={tr("app.mainNavigation")} data-tv-region="navigation" data-tv-columns="1"><div className="tv-brand"><Logo size={32}/><span>HGhubX <small>TV</small></span></div>{enabledNav.map(({id,label,Icon})=>{const labelText=tr(label);return <button key={id} ref={id==="home"?navHomeRef:undefined} data-tv-focus={`nav-${id}`} data-tv-long-press={id==="home"&&sourceSwitchAvailable?"true":undefined} className={id==="settings"?"tv-nav-settings":""} aria-label={id==="settings"&&hasUpdate?tr("tv.updateAvailable",labelText):labelText} title={id==="home"&&sourceSwitchAvailable?tr("tv.longPressOrPressMenuTo"):undefined} aria-current={!current&&tab===id?"page":undefined} {...(id==="home"?homeLongPress.bind:{})} onClick={event=>{if(id==="home"&&homeLongPress.consumeSuppressedClick(event))return;navigate(id);}}><Icon size={26}/><span>{labelText}</span>{id==="settings"&&hasUpdate&&<em className="tv-update-dot" aria-hidden="true"/>}</button>;})}</nav>}
    <main className={`tv-main-area${demoActive&&!current?" is-demo-active":""}`} hidden={!!current}>
      {demoActive&&!current&&tab!=="settings"&&(
        <div className="tv-demo-banner" role="status" data-tv-region="demo-banner" data-tv-columns="1">
          <span>{tr("source.offlineDemo")}</span>
          <button data-tv-focus="demo-remove" disabled={demoBusy} onClick={()=>void removeDemoOffline()}>
            {demoBusy?tr("tv.removing"):tr("source.removeDemo")}
          </button>
        </div>
      )}
      {needsSource&&tab!=="settings"?(
        <div className="tv-page-scroll tv-source-empty" data-tv-scroll-id="page-source-empty">
          <div className="tv-connect-hero">
            <h1 className="tv-connect-hero-head">{tr("common.importSource")}</h1>
            <TvLanPushPanel onImported={refreshSourceState} />
            <div className="tv-demo-entry" data-tv-region="source-demo" data-tv-columns="1">
              <button data-tv-focus="source-try-demo" disabled={demoBusy} onClick={()=>void tryDemoOffline()}>
                {demoBusy?tr("tv.loadingPending"):tr("source.tryOfflineDemoSource")}
              </button>
            </div>
            {demoErr&&<p role="alert" className="tv-lan-error">{demoErr}</p>}
          </div>
        </div>
      ):visited.filter(name=>enabledNav.some(item=>item.id===name)).map(name=><div key={name} hidden={tab!==name} className="tv-page-scroll" data-tv-scroll-id={`page-${name}`}>
        <TvErrorBoundary name={`tv-tab:${name}`} resetKeys={[name,tv.sourceKey]} onHome={name!==defaultTab?()=>navigate(defaultTab):undefined}>
          {name==="home"&&<HomePage active={tab==="home"&&!current} onOpen={open}/>}{name==="browse"&&<BrowsePage active={tab==="browse"&&!current} onOpen={open}/>}{name==="search"&&<SearchPage key={tv.sourceKey} source={tv.source} paused={playing||tab!=="search"||!!current} allowVideos={!activeSource||activeSource.capabilities.home} allowPosts={!activeSource||activeSource.capabilities.posts} onOpen={open}/>}{name==="library"&&<LibraryPage active={tab==="library"&&!current} onOpen={open}/>}{name==="settings"&&<SettingsPage requestedGroup={settingsGroupRequest}/>}
        </TvErrorBoundary>
      </div>)}
    </main>
    {current?.kind==="detail"&&<div className="tv-detail-route" data-tv-scroll-id={page}><TvErrorBoundary name="tv-detail" modal resetKeys={[page,tv.sourceKey]} onBack={back} onHome={()=>setStack([])}><DetailPage key={contentKey(current.content)} content={current.content} sourceKey={tv.sourceKey} progress={entry?.progress} favorite={!!entry?.favorite} onFavorite={tv.toggleFavorite} onBack={back} onMetadata={metadata} onPlay={(content,part,seconds=0)=>{if(!allowPlayback)return;rememberFocus(page);setStack(s=>[...s,{kind:"player",content,part,seconds}]);}}/></TvErrorBoundary></div>}
    {current?.kind==="player"&&<TvErrorBoundary name="tv-player" modal resetKeys={[page,tv.sourceKey]} onBack={back} onHome={()=>setStack([])}><PlayerPage key={contentKey(current.content)} content={current.content} sourceKey={tv.sourceKey} preferDirect={Boolean(activeSource?.capabilities.playback.mp4&&!activeSource?.capabilities.playback.hls)} part={current.part} resumeSeconds={current.seconds} favorite={!!entry?.favorite} rate={playback.rate} quality={playback.quality} autoNext={playback.autoplayNext} skipIntroSecs={playback.skipIntroSecs} skipOutroSecs={playback.skipOutroSecs} onPreferencesChange={setPlaybackPreferences} onFavorite={tv.toggleFavorite} onProgress={tv.progress} onMetadata={metadata} onBack={back}/></TvErrorBoundary>}
    {globalNotice&&<div className="tv-notice" role="alert">{globalNotice}</div>}
    {tv.syncNotice&&<div className="tv-sync-toast" role="status">{tv.syncNotice}</div>}
    {sourceSwitcherOpen&&sourceSwitchAvailable&&<TvSourceSwitcher onClose={()=>setSourceSwitcherOpen(false)} onManage={()=>{setSourceSwitcherOpen(false);setSettingsGroupRequest(prev=>({group:"视频源",seq:(prev?.seq??0)+1}));navigate("settings");}}/>}
    {deepLink&&<TvModal id="tv-deep-link" title={tr("common.importSource")} onClose={()=>{if(!deepBusy){setDeepErr("");clearDeepLink();}}}>
      <code style={{display:"block",wordBreak:"break-all",marginBottom:14,opacity:.85}}>{deepLink}</code>
      {deepErr&&<p role="alert" style={{color:"#f87171",marginBottom:10}}>{deepErr}</p>}
      <div className="tv-options">
        <button data-tv-focus="dl-cancel" disabled={deepBusy} onClick={()=>{setDeepErr("");clearDeepLink();}}>{tr("common.cancel")}</button>
        <button data-tv-focus="dl-go" disabled={deepBusy} onClick={()=>{setDeepBusy(true);setDeepErr("");void api.sourceImport(deepLink,true).then(()=>{window.dispatchEvent(new Event("hg:line-changed"));window.dispatchEvent(new Event("hg:source-changed"));clearDeepLink();}).catch(e=>setDeepErr(formatSourceImportError(e).message)).finally(()=>setDeepBusy(false));}}>{deepBusy?tr("common.importing"):tr("common.import")}</button>
      </div>
    </TvModal>}
    <TvLaunchLanguageBar suppressed={Boolean(current) || tab === "settings" || sourceSwitcherOpen || Boolean(deepLink)} />
    <OledBurnInGuard
      enabled={playback.oledGuard}
      edition="tv"
      dimAfterMs={120_000}
      subscribeActivity={subscribeRemoteActivity}
      registerWakeInterceptor={registerOledWake}
    />
  </div>;
}
