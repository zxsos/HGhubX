import { useEffect, useMemo, useState } from "react";
import { api, isMobile, type SourceStateSnapshot } from "../../shared/api/api";
import { useStore } from "../../shared/model/store";
import { Button, Surface } from "../../shared/ui/ios/controls";
import { Modal, Sheet } from "../../shared/ui/ui";
import { ICheck, IClose, ILink, IPin } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { isDemoOfflineSource } from "../../shared/lib/demoSource";
import { STORAGE_KEYS } from "../../shared/storage/storage";
import {
  EMPTY_ORGANIZATION, filterOrganizedSources, organizationEntry, readSourceOrganization,
} from "./sourceOrganization";

function notifySourceChanged() {
  window.dispatchEvent(new CustomEvent("hg:line-changed"));
  window.dispatchEvent(new CustomEvent("hg:source-changed"));
}

export default function SourceQuickSwitcher({ open, onClose, onManage }: {
  open: boolean;
  onClose: () => void;
  onManage: () => void;
}) {
  const { sourceState, toast } = useStore();
  const initialState = sourceState && sourceState !== "unsupported" ? sourceState : null;
  const [state, setState] = useState<SourceStateSnapshot | null>(initialState);
  const [organization, setOrganization] = useState(EMPTY_ORGANIZATION);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) {
      setBusyId("");
      setError("");
      return;
    }
    let alive = true;
    if (initialState) setState(initialState);
    const load = async (showError: boolean) => {
      try {
        const next = await api.sourceState();
        if (!alive) return;
        setState(next);
        if (showError) setError("");
      } catch (e) {
        if (alive && showError) setError(e instanceof Error ? e.message : String(e || tr("加载失败")));
      }
    };
    const refreshOrg = () => {
      try { setOrganization(readSourceOrganization()); } catch { /* 保留默认排序 */ }
    };
    const onSourceChanged = () => { void load(false); };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.sourceOrganization || event.key === null) refreshOrg();
    };
    refreshOrg();
    void load(true);
    window.addEventListener("hg:source-changed", onSourceChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      alive = false;
      window.removeEventListener("hg:source-changed", onSourceChanged);
      window.removeEventListener("storage", onStorage);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const installed = state?.sources ?? [];
  const groupNames = useMemo(
    () => new Map(organization.groups.map((group) => [group.id, group.name])),
    [organization.groups],
  );
  const orderedSources = useMemo(
    () => filterOrganizedSources(installed, organization, "all", ""),
    [installed, organization],
  );

  const handleClose = () => {
    if (!busyId) onClose();
  };

  const selectSource = async (id: string, name: string, active: boolean) => {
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
      notifySourceChanged();
      toast(tr("已启用：{0}", name), "ok");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e || tr("失败")));
    } finally {
      setBusyId("");
    }
  };

  const content = (
    <div className="p-4 space-y-3" data-source-quick-switcher>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[16px] font-bold text-on">{tr("切换视频源")}</h2>
        <Button className="ios-icon-button" aria-label={tr("关闭")} disabled={!!busyId} onClick={handleClose}>
          <IClose size={16} />
        </Button>
      </div>

      {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}

      {orderedSources.length === 0 ? (
        <Surface className="rounded-(--r-md) bg-s2 p-4 text-center space-y-2">
          <div className="text-[13px] text-mut">{tr("暂无视频源")}</div>
        </Surface>
      ) : (
        <div role="radiogroup" aria-label={tr("切换视频源")} className="space-y-1.5 max-h-[55vh] overflow-y-auto pr-0.5">
          {orderedSources.map((src) => {
            const entry = organizationEntry(organization, src.id);
            const groupName = entry.groupId ? groupNames.get(entry.groupId) : undefined;
            const switching = busyId === src.id;
            return (
              <Button
                key={src.id}
                type="button"
                role="radio"
                aria-checked={src.active}
                data-source-switch-id={src.id}
                data-autofocus={src.active ? "" : undefined}
                disabled={!!busyId}
                onClick={() => void selectSource(src.id, src.name, src.active)}
                className={`w-full min-h-12 px-3 py-2.5 rounded-(--r-md) text-left flex items-center justify-between gap-3 transition-colors pressable ${
                  src.active
                    ? "bg-primary/14 ring-1 ring-primary/45 text-on"
                    : "bg-s2 text-on"
                }`}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {entry.pinned && <IPin size={12} className="shrink-0 text-primary" aria-hidden="true" />}
                    <span className="text-[14px] font-semibold truncate">{src.name}</span>
                    <span className="shrink-0 text-[11px] font-mono text-dim">v{src.version}</span>
                    {isDemoOfflineSource(src) && (
                      <span className="shrink-0 px-1.5 py-0.5 rounded-full bg-s3 text-[10px] font-medium text-mut">{tr("示例")}</span>
                    )}
                  </div>
                  {(groupName || entry.note) && (
                    <div className="flex items-center gap-1.5 min-w-0 text-[12px] text-mut">
                      {groupName && <span className="shrink-0 px-1.5 py-px rounded-md bg-s3 text-[11px]">{groupName}</span>}
                      {entry.note && <span className="truncate">{entry.note}</span>}
                    </div>
                  )}
                </div>
                <div className="shrink-0 flex items-center gap-1 text-[12px] font-medium">
                  {switching ? (
                    <span className="text-mut">{tr("切换中…")}</span>
                  ) : src.active ? (
                    <span className="inline-flex items-center gap-1 text-primary">
                      <ICheck size={15} aria-hidden="true" />
                      <span>{tr("使用中")}</span>
                    </span>
                  ) : null}
                </div>
              </Button>
            );
          })}
        </div>
      )}

      <div className="pt-1">
        <Button
          type="button"
          variant="secondary"
          disabled={!!busyId}
          onClick={() => { onClose(); onManage(); }}
          className="w-full min-h-11 text-[13px] font-medium inline-flex items-center justify-center gap-1.5"
        >
          <ILink size={15} aria-hidden="true" />
          <span>{tr("管理视频源")}</span>
        </Button>
      </div>
    </div>
  );

  return isMobile ? (
    <Sheet open={open} onClose={handleClose} label={tr("切换视频源")}>{content}</Sheet>
  ) : (
    <Modal open={open} onClose={handleClose} label={tr("切换视频源")} width={460}>{content}</Modal>
  );
}
