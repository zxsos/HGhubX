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
    return Number.isInteger(idx) && idx >= 0 ? tr("分段 {0}", idx + 1) : tr("分段 {0}", part);
  }
  return tr("第 {0} 集", part);
}

function formatLibraryProgress(content: TvContent, part: string, seconds: number, duration: number, showNewHint: boolean) {
  const watchedEp = content.kind === "video" ? Number(part) || 0 : 0;
  const finishedPart = duration > 0 && seconds >= Math.max(1, duration - 3);
  const base = finishedPart && watchedEp > 0
    ? tr("已看完第 {0} 集", watchedEp)
    : `${formatPartLabel(content.kind, part)} · ${fmtTime(seconds)}`;
  if (showNewHint && watchedEp > 0 && content.episodeCount && content.episodeCount > watchedEp && finishedPart) {
    return tr("{0} · 新更 {1} 集", base, content.episodeCount - watchedEp);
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
  return <><header className="tv-page-heading"><h1>{tr("我的片库")}</h1></header>
    <div className="tv-tabs" data-tv-region="library-tabs"><button data-tv-focus="favorites" aria-pressed={tab==="favorites"} onClick={()=>setTab("favorites")}>{tr("本地收藏")}</button><button data-tv-focus="history" aria-pressed={tab==="history"} onClick={()=>setTab("history")}>{tr("观看历史与续播")}</button>{tab==="history"&&items.length>0&&<button data-tv-focus="clear-history" onClick={()=>{setError("");setConfirm(true);}}>{tr("清空历史")}</button>}</div>
    <div className="tv-grid" data-tv-region="library-grid" data-tv-columns="5">{items.map(item=><div key={item.key}><LibraryCard content={item.content} onOpen={onOpen} active={active}/>{item.progress&&<small>{formatLibraryProgress(item.content,item.progress.part,item.progress.seconds,item.progress.duration,tab==="favorites")}</small>}</div>)}</div>
    {!items.length&&<p className="tv-status">{tab==="favorites"?tr("当前视频源还没有收藏，进入详情即可收藏作品。"):tr("当前视频源观看后会在这里保存进度。")}</p>}
    {confirm&&<TvModal id="clear-history" title={tr("清空当前视频源的观看历史？")} onClose={closeConfirm}><p>{tr("仅清空当前视频源的观看历史，收藏与其他视频源记录均会保留。")}</p>{error&&<p role="alert">{error}</p>}<div className="tv-options" data-tv-region="clear-history-actions"><button data-tv-initial="" data-tv-focus="cancel-clear-history" disabled={busy} onClick={closeConfirm}>{tr("取消")}</button><button className="tv-danger-btn" data-tv-focus="confirm-clear-history" disabled={busy} onClick={()=>void handleClearHistory()}>{busy?tr("清空中…"):tr("确认清空")}</button></div></TvModal>}
  </>;
}
