import { useEffect, useState } from "react";
import { api, type SourceStateSnapshot } from "../shared/api/api";
import { isDemoOfflineSource } from "../shared/lib/demoSource";
import { useTv } from "./TvProvider";
import { TvModal } from "./ui";

export default function TvSourceSwitcher({ onClose, onManage }: {
  onClose: () => void;
  onManage: () => void;
}) {
  const { sourceState, refreshSourceState } = useTv();
  const initialState = sourceState && sourceState !== "unsupported" ? sourceState : null;
  const [state, setState] = useState<SourceStateSnapshot | null>(initialState);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const load = async (showError: boolean) => {
      try {
        const next = await api.sourceState();
        if (!alive) return;
        setState(next);
        if (showError) setError("");
      } catch (e) {
        if (alive && showError) setError(e instanceof Error ? e.message : String(e || "加载失败"));
      }
    };
    const onSourceChanged = () => { void load(false); };
    void load(true);
    window.addEventListener("hg:source-changed", onSourceChanged);
    return () => {
      alive = false;
      window.removeEventListener("hg:source-changed", onSourceChanged);
    };
  }, []);

  const sources = state?.sources ?? [];
  const handleClose = () => { if (!busyId) onClose(); };

  const activate = async (id: string, active: boolean) => {
    if (busyId) return;
    if (active) {
      onClose();
      return;
    }
    setBusyId(id);
    setError("");
    try {
      const next = await api.sourceActivate(id);
      setState(next);
      window.dispatchEvent(new Event("hg:line-changed"));
      window.dispatchEvent(new Event("hg:source-changed"));
      refreshSourceState();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e || "切换失败"));
    } finally {
      setBusyId("");
    }
  };

  return (
    <TvModal id="tv-source-switcher" title="切换视频源" onClose={handleClose}>
      {error && <p role="alert" className="tv-lan-error">{error}</p>}
      {sources.length === 0 ? (
        <p className="tv-source-switch-empty">暂无已安装视频源</p>
      ) : (
        <div className="tv-source-list" role="radiogroup" aria-label="切换视频源" data-tv-region="tv-source-switcher-list" data-tv-columns="1">
          {sources.map((src) => {
            const switching = busyId === src.id;
            return (
              <button
                key={src.id}
                className={`tv-source-switch-item${src.active ? " is-active" : ""}`}
                role="radio"
                aria-checked={src.active}
                aria-current={src.active ? "true" : undefined}
                data-tv-focus={`switch-src-${src.id}`}
                data-tv-initial={src.active ? "" : undefined}
                disabled={!!busyId}
                onClick={() => void activate(src.id, src.active)}
              >
                <span className="tv-source-head">
                  <span className="tv-source-name">{src.name}</span>
                  <span className="tv-source-ver">v{src.version}</span>
                  {isDemoOfflineSource(src) && <span className="tv-badge">示例</span>}
                </span>
                <span className="tv-source-switch-status">
                  {switching ? "切换中…" : src.active ? "使用中" : ""}
                </span>
              </button>
            );
          })}
        </div>
      )}
      <div className="tv-options tv-source-switch-footer" data-tv-region="tv-source-switcher-actions">
        <button data-tv-focus="switch-src-manage" disabled={!!busyId} onClick={() => { onClose(); onManage(); }}>
          管理视频源
        </button>
      </div>
    </TvModal>
  );
}
