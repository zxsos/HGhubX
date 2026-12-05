import { useRef, useState } from "react";
import { fmtTime } from "../shared/api/api";
import { tr } from "../shared/i18n";
import type { TvContent } from "./model";
import { useTv } from "./TvProvider";
import { TvModal } from "./ui";
import { LibraryCard } from "./LibraryCard";

function formatPartLabel(kind: TvContent["kind"], part: string) {
  if (kind === "post") {
    const idx = Number(part);
    return Number.isInteger(idx) && idx >= 0 ? tr("tv.segment", idx + 1) : tr("tv.segment", part);
  }
  return tr("common.ep", part);
}

function formatLibraryProgress(content: TvContent, part: string, seconds: number, duration: number, showNewHint: boolean) {
  const watchedEp = content.kind === "video" ? Number(part) || 0 : 0;
  const finishedPart = duration > 0 && seconds >= Math.max(1, duration - 3);
  const base = finishedPart && watchedEp > 0
    ? tr("shared.finishedEp", watchedEp)
    : `${formatPartLabel(content.kind, part)} · ${fmtTime(seconds)}`;
  if (showNewHint && watchedEp > 0 && content.episodeCount && content.episodeCount > watchedEp && finishedPart) {
    return tr("tv.new", base, content.episodeCount - watchedEp);
  }
  return base;
}

export default function LibraryPage({onOpen,active=true}:{onOpen:(content:TvContent)=>void;active?:boolean}) {
  const {library,clearHistory}=useTv(),[tab,setTab]=useState("favorites"),[confirm,setConfirm]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const clearBusyRef = useRef(false);
  const items=library.filter(item=>tab==="favorites"?item.favorite:!!item.progress).sort((a,b)=>(b.progress?.updatedAt||0)-(a.progress?.updatedAt||0));
  const closeConfirm = () => {
    if (clearBusyRef.current || busy) return;
    setError("");
    setConfirm(false);
  };
  const handleClearHistory = async () => {
    if (clearBusyRef.current) return;
    clearBusyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await clearHistory();
      setError("");
      setConfirm(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      clearBusyRef.current = false;
      setBusy(false);
    }
  };
  return <><header className="tv-page-heading"><h1>{tr("tv.myLibrary")}</h1></header>
    <div className="tv-tabs" data-tv-region="library-tabs"><button data-tv-focus="favorites" aria-pressed={tab==="favorites"} onClick={()=>setTab("favorites")}>{tr("tv.favorites2")}</button><button data-tv-focus="history" aria-pressed={tab==="history"} onClick={()=>setTab("history")}>{tr("tv.watchHistory")}</button>{tab==="history"&&items.length>0&&<button data-tv-focus="clear-history" onClick={()=>{setError("");setConfirm(true);}}>{tr("tv.clearHistory")}</button>}</div>
    <div className="tv-grid" data-tv-region="library-grid" data-tv-columns="5">{items.map(item=><div key={item.key}><LibraryCard content={item.content} onOpen={onOpen} active={active}/>{item.progress&&<small>{formatLibraryProgress(item.content,item.progress.part,item.progress.seconds,item.progress.duration,tab==="favorites")}</small>}</div>)}</div>
    {!items.length&&<p className="tv-status">{tab==="favorites"?tr("tv.noFavoritesForTheCurrentSource"):tr("tv.watchProgressForTheCurrentSource")}</p>}
    {confirm&&<TvModal id="clear-history" title={tr("tv.clearWatchHistoryForCurrentSource")} onClose={closeConfirm}><p>{tr("tv.onlyWatchHistoryForTheCurrent")}</p>{error&&<p role="alert">{error}</p>}<div className="tv-options" data-tv-region="clear-history-actions"><button data-tv-initial="" data-tv-focus="cancel-clear-history" disabled={busy} onClick={closeConfirm}>{tr("common.cancel")}</button><button className="tv-danger-btn" data-tv-focus="confirm-clear-history" disabled={busy} onClick={()=>void handleClearHistory()}>{busy?tr("account.clearing"):tr("common.clearAll")}</button></div></TvModal>}
  </>;
}
