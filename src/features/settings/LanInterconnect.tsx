import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  isMobile,
  platform,
  type TvBidirectionalSyncResult,
  type TvSyncData,
} from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { copyText } from "../../shared/lib/clipboard";
import { decodeQrFromFile } from "../../shared/lib/qrDecode";
import {
  applyIncomingSourceOrganization,
  exportSourceOrganizationMap,
} from "../../shared/lan/merge";
import type {
  LanCatalogItem,
  LanCatalogStatus,
  LanDeviceKind,
  LanDiscoveredPeer,
  LanSyncPayload,
} from "../../shared/lan/types";
import { useLanInterconnect } from "../../shared/lan/useLanInterconnect";
import {
  mergeContentPreferences,
  useContentPreferences,
} from "../../shared/model/contentPreferences";
import { useHistory, useStore } from "../../shared/model/store";
import { autoLineEnabled, setAutoLine } from "../../shared/network/autoLine";
import { ICheck, IRefresh, IScan } from "../../shared/ui/icons";
import { Button, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import QrCode from "../../shared/ui/QrCode";
import { ConfirmDialog, DialogHeader, Modal, Sheet, Toggle } from "../../shared/ui/ui";
import { deviceKindLabel, LanDeviceKindIcon } from "./LanHandoffModal";
import SourceCheckbox from "./SourceCheckbox";
import "../../styles/lan-interconnect.css";

const TvQrSyncModal = lazy(() => import("./TvQrSyncModal"));

let activeForegroundCount = 0;

/** Used by App.tsx so global background listeners do not double-apply while LanInterconnect is open. */
export function isLanInterconnectForegroundActive(): boolean {
  return activeForegroundCount > 0;
}

export function standardDeviceKind(): LanDeviceKind {
  return isMobile ? "phone" : "desktop";
}

export function defaultStandardDeviceName(): string {
  if (platform === "ios") return "iPhone";
  if (platform === "android") return tr("tvSync.androidPhone");
  if (platform === "harmony") return "HarmonyOS";
  if (platform === "macos") return "Mac";
  if (platform === "windows") return "Windows";
  return "Linux";
}

export function notifyLanSourceChanged(): void {
  window.dispatchEvent(new CustomEvent("hg:line-changed"));
  window.dispatchEvent(new CustomEvent("hg:source-changed"));
}

export type StandardLanSyncContext = {
  installedSourceIds?: Iterable<string>;
  activeSourceId?: string | null;
  accountScope: string;
  mergePeerLibraries: ReturnType<typeof useStore>["mergePeerLibraries"];
  setPreferHevc: (on: boolean) => void;
};

/** Apply an incoming v2 LAN sync payload safely for Standard edition (source-scoped, non-destructive). */
export async function applyStandardLanSyncPayload(
  payload: LanSyncPayload,
  ctx: StandardLanSyncContext,
): Promise<string> {
  let installedIds: string[] | undefined;
  let activeSid: string | null = ctx.activeSourceId?.trim() || null;
  try {
    const state = await api.sourceState();
    installedIds = state.sources.map((s) => s.id);
    if (state.activeSourceId?.trim()) {
      activeSid = state.activeSourceId.trim();
    }
  } catch {
    installedIds = ctx.installedSourceIds ? [...ctx.installedSourceIds] : undefined;
  }

  let pulled = 0;
  if (payload.libraries) {
    const res = ctx.mergePeerLibraries(payload.libraries, installedIds, ctx.accountScope);
    pulled += res.addedFavs + res.addedPostFavs + res.updatedHistory;
  }
  if (payload.contentPrefs) {
    mergeContentPreferences({
      blockedTags: payload.contentPrefs.blockedTags,
      pinnedTags: payload.contentPrefs.pinnedTags,
    });
  }
  if (payload.sourceOrg) {
    applyIncomingSourceOrganization(payload.sourceOrg, installedIds);
  }
  if (payload.playbackPrefs) {
    const pb = payload.playbackPrefs;
    if (typeof pb.preferHevc === "boolean") {
      ctx.setPreferHevc(pb.preferHevc);
    }
    const activeLine = activeSid && pb.lineBySource ? pb.lineBySource[activeSid] : undefined;
    let lineApplied = false;
    if (typeof pb.autoLine === "boolean") {
      await setAutoLine(pb.autoLine).catch(() => {});
      if (!pb.autoLine && activeLine) {
        await api.lineSet(activeLine).then(() => { lineApplied = true; }).catch(() => {});
      }
    } else if (activeLine && !autoLineEnabled()) {
      await api.lineSet(activeLine).then(() => { lineApplied = true; }).catch(() => {});
    }
    if (lineApplied) {
      window.dispatchEvent(new Event("hg:line-changed"));
    }
  }
  return pulled > 0
    ? `${tr("lan.syncComplete")} · ${tr("tvSync.pulled", pulled)}`
    : tr("lan.syncComplete");
}

function formatLastSync(ts?: number | null): string {
  if (!ts) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (diff < 60) return tr("tv.justNow");
  if (diff < 3600) return tr("tvSync.mAgo", Math.floor(diff / 60));
  if (diff < 86400) return tr("tvSync.hAgo", Math.floor(diff / 3600));
  return tr("tvSync.dAgo", Math.floor(diff / 86400));
}

function formatSasCode(raw: string): string {
  return raw.replace(/\s+/g, "").split("").join(" ");
}

function catalogStatusLabel(status: LanCatalogStatus): string {
  switch (status) {
    case "new": return tr("lan.statusNew");
    case "upgrade": return tr("lan.statusUpgrade");
    case "same": return tr("lan.statusSame");
    case "older": return tr("lan.statusOlder");
    case "conflict": return tr("lan.statusConflict");
  }
}

export function LanInterconnectIcon({ size = 16, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <rect x="2.5" y="4" width="11.5" height="9" rx="1.8" />
      <path d="M6.5 16h4.5" />
      <rect x="14.5" y="10.5" width="7" height="10.5" rx="1.6" />
      <path d="M17.2 18.5h1.6" />
    </svg>
  );
}

export default function LanInterconnect({
  open = true,
  embedded = false,
  onClose,
  onSourcesChanged,
  initialTarget = null,
}: {
  open?: boolean;
  embedded?: boolean;
  onClose?: () => void;
  onSourcesChanged?: () => void;
  initialTarget?: string | null;
}) {
  const {
    user,
    accountScope,
    accountSync,
    syncAccount,
    favs,
    postFavs,
    preferHevc,
    setPreferHevc,
    activeSource,
    sourceState,
    refreshSourceState,
    mergePeerLibrary,
    mergePeerLibraries,
    exportSourceLibraries,
    toast,
  } = useStore();
  const history = useHistory(open);
  const { preferences: contentPrefs } = useContentPreferences();

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);
  const [rememberIncoming, setRememberIncoming] = useState(true);
  const [respondingIncoming, setRespondingIncoming] = useState(false);

  const [actionTab, setActionTab] = useState<"sources" | "sync">("sources");
  const [sourceDirection, setSourceDirection] = useState<"send" | "pull">("send");
  const [selectedSendIds, setSelectedSendIds] = useState<string[]>([]);
  const [selectedPullIds, setSelectedPullIds] = useState<string[]>([]);
  const [overwriteConflicts, setOverwriteConflicts] = useState(false);

  const [syncLibrary, setSyncLibrary] = useState(true);
  const [syncContentPrefs, setSyncContentPrefs] = useState(true);
  const [syncSourceOrg, setSyncSourceOrg] = useState(true);
  const [syncPlaybackPrefs, setSyncPlaybackPrefs] = useState(false);

  const [fallbackOpen, setFallbackOpen] = useState(!isMobile);
  const [manualAddr, setManualAddr] = useState("");
  const [manualCode, setManualCode] = useState("");
  const [cameraScanOpen, setCameraScanOpen] = useState(false);
  const [legacyPinPeer, setLegacyPinPeer] = useState<LanDiscoveredPeer | null>(null);
  const [legacyPinCode, setLegacyPinCode] = useState("");
  const [unpairTarget, setUnpairTarget] = useState<{ pairId: string; name: string } | null>(null);
  const [unpairBusy, setUnpairBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [receivingNotice, setReceivingNotice] = useState("");

  const imageInputRef = useRef<HTMLInputElement>(null);
  const consumedTargetRef = useRef<string | null>(null);
  const seededSessionIdRef = useRef<string | null>(null);

  const installedIds = useMemo(
    () => (sourceState && sourceState !== "unsupported" ? sourceState.sources.map((s) => s.id) : undefined),
    [sourceState],
  );
  const favoritesUnknown = Boolean(user && !accountSync.favoritesKnown);

  useEffect(() => {
    if (!open) return undefined;
    activeForegroundCount++;
    return () => {
      activeForegroundCount = Math.max(0, activeForegroundCount - 1);
    };
  }, [open]);

  const getLocalSnapshot = useCallback(async (): Promise<LanSyncPayload> => {
    let ids = installedIds;
    try {
      const snap = await api.sourceState();
      ids = snap.sources.map((s) => s.id);
    } catch { /* use store fallback */ }

    let lineBySource: Record<string, string> | undefined;
    if (activeSource?.id) {
      try {
        const line = await api.lineState();
        if (line.base) lineBySource = { [activeSource.id]: line.base };
      } catch { /* optional */ }
    }

    return {
      libraries: exportSourceLibraries(ids),
      contentPrefs: {
        blockedTags: contentPrefs.blockedTags,
        pinnedTags: contentPrefs.pinnedTags,
      },
      sourceOrg: exportSourceOrganizationMap(ids),
      playbackPrefs: {
        preferHevc,
        autoLine: autoLineEnabled(),
        ...(lineBySource ? { lineBySource } : {}),
      },
    };
  }, [installedIds, activeSource?.id, exportSourceLibraries, contentPrefs.blockedTags, contentPrefs.pinnedTags, preferHevc]);

  const applyIncomingSync = useCallback(async (payload: LanSyncPayload) => {
    const summary = await applyStandardLanSyncPayload(payload, {
      installedSourceIds: installedIds,
      activeSourceId: activeSource?.id ?? null,
      accountScope,
      mergePeerLibraries,
      setPreferHevc,
    });
    setReceivingNotice(summary);
    toast(summary, "ok");
    return summary;
  }, [installedIds, activeSource?.id, accountScope, mergePeerLibraries, setPreferHevc, toast]);

  const handleSourcesChanged = useCallback(async (ev?: { importedCount: number; fromName?: string }) => {
    notifyLanSourceChanged();
    refreshSourceState();
    onSourcesChanged?.();
    if (ev && ev.importedCount > 0) {
      const msg = tr("lan.sourcesImported", ev.importedCount);
      setReceivingNotice(msg);
      toast(msg, "ok");
    }
  }, [onSourcesChanged, refreshSourceState, toast]);

  const buildLegacySyncData = useCallback(async (): Promise<TvSyncData> => {
    let lineBase: string | null = null;
    try {
      const line = await api.lineState();
      lineBase = line.base || null;
    } catch { /* optional */ }
    return {
      favs: favoritesUnknown ? [] : favs,
      postFavs: favoritesUnknown ? [] : postFavs,
      history: history.map((h) => ({ id: h.id, ep: h.ep, t: h.t, dur: h.dur, at: h.at })),
      contentPreferences: {
        blockedTags: contentPrefs.blockedTags,
        pinnedTags: contentPrefs.pinnedTags,
        paused: contentPrefs.paused,
        hideUntagged: contentPrefs.hideUntagged,
      },
      preferHevc,
      autoLine: autoLineEnabled(),
      lineBase,
    };
  }, [favoritesUnknown, favs, postFavs, history, contentPrefs, preferHevc]);

  const applyLegacySyncResult = useCallback((res: TvBidirectionalSyncResult): string => {
    const merged = mergePeerLibrary({
      favs: res.tvSync.favs,
      postFavs: res.tvSync.postFavs,
      history: res.tvSync.history,
    });
    if (res.tvSync.contentPreferences) {
      mergeContentPreferences(res.tvSync.contentPreferences);
    }
    if (res.importedSourceFromTv) {
      notifyLanSourceChanged();
      refreshSourceState();
      onSourcesChanged?.();
    }
    const pulled = merged.addedFavs + merged.addedPostFavs + merged.updatedHistory;
    const title = res.legacySourceOnly
      ? tr("tvSync.sourceConfiguredOlderTvDoesntSupport")
      : tr("tvSync.syncedWith", res.tvName);
    const msg = pulled > 0 ? `${title} · ${tr("tvSync.pulled", pulled)}` : title;
    toast(msg, res.legacySourceOnly ? "info" : "ok");
    return msg;
  }, [mergePeerLibrary, onSourcesChanged, refreshSourceState, toast]);

  const lan = useLanInterconnect({
    enabled: open,
    edition: "standard",
    deviceKind: standardDeviceKind(),
    defaultDeviceName: defaultStandardDeviceName(),
    getLocalSnapshot,
    applyIncomingSync,
    onSourcesChanged: handleSourcesChanged,
    legacy: {
      buildLegacySyncData,
      applyLegacySyncResult,
      hasActiveSource: () => Boolean(activeSource),
    },
  });

  // Reset UI states cleanly on close
  useEffect(() => {
    if (open) return;
    setEditingName(false);
    setLegacyPinPeer(null);
    setLegacyPinCode("");
    setUnpairTarget(null);
    setCameraScanOpen(false);
    setReceivingNotice("");
    consumedTargetRef.current = null;
    seededSessionIdRef.current = null;
  }, [open]);

  // Sync incoming remember checkbox with request default
  useEffect(() => {
    if (lan.incomingRequest) {
      setRememberIncoming(lan.incomingRequest.wantRemember ?? true);
    }
  }, [lan.incomingRequest]);

  // Pre-select default sources whenever a new session catalog loads
  useEffect(() => {
    const sid = lan.activeSession?.sessionId ?? null;
    if (!sid || !lan.catalog) {
      if (!sid) seededSessionIdRef.current = null;
      return;
    }
    if (seededSessionIdRef.current === sid) return;
    seededSessionIdRef.current = sid;

    const activeLocal = lan.catalog.localSources.find((s) => s.active && !s.isDemo)
      ?? lan.catalog.localSources.find((s) => s.active);
    setSelectedSendIds(activeLocal ? [activeLocal.id] : []);

    const autoPull = lan.catalog.peerSources
      .filter((s) => s.statusWithPeer === "new" || s.statusWithPeer === "upgrade")
      .map((s) => s.id);
    setSelectedPullIds(autoPull);
  }, [lan.activeSession?.sessionId, lan.catalog]);

  // Keep selections pruned to available catalog entries
  useEffect(() => {
    if (!lan.catalog) return;
    const localSet = new Set(lan.catalog.localSources.map((s) => s.id));
    const peerSet = new Set(lan.catalog.peerSources.map((s) => s.id));
    setSelectedSendIds((prev) => prev.filter((id) => localSet.has(id)));
    setSelectedPullIds((prev) => prev.filter((id) => peerSet.has(id)));
  }, [lan.catalog]);

  // Auto-connect if launched with an initial QR / manual target
  useEffect(() => {
    if (!open || !initialTarget || !lan.sessionInfo) return;
    if (consumedTargetRef.current === initialTarget) return;
    consumedTargetRef.current = initialTarget;
    void lan.connectManualOrQr(initialTarget).then((res) => {
      if (res.status === "rejected") toast(tr("lan.connectRejected"), "info");
      else if (res.status === "timeout") toast(tr("lan.connectTimeout"), "info");
    }).catch(() => {});
  }, [open, initialTarget, lan.sessionInfo, lan.connectManualOrQr, toast]);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await lan.refresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleSaveName = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || savingConfig) return;
    setSavingConfig(true);
    try {
      await lan.updateConfig({ deviceName: trimmed });
      setEditingName(false);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err || tr("common.failed")), "info");
    } finally {
      setSavingConfig(false);
    }
  };

  const handleToggleBackground = async (nextOn: boolean) => {
    if (savingConfig) return;
    setSavingConfig(true);
    try {
      const updated = await lan.updateConfig({ allowBackground: nextOn });
      window.dispatchEvent(
        new CustomEvent("hg:lan-bg-config-changed", { detail: { allowBackground: updated.allowBackground } }),
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err || tr("common.failed")), "info");
    } finally {
      setSavingConfig(false);
    }
  };

  const handlePeerClick = async (peer: LanDiscoveredPeer) => {
    if (lan.busy) return;
    if (lan.activeSession?.peer.deviceId && lan.activeSession.peer.deviceId === peer.deviceId) return;
    if (peer.protocolVersion === 1 && !peer.paired) {
      setLegacyPinPeer(peer);
      setLegacyPinCode("");
      return;
    }
    try {
      if (lan.activeSession) {
        await lan.disconnect();
      }
      const res = await lan.connectPeer(peer);
      if (res.status === "rejected") toast(tr("lan.connectRejected"), "info");
      else if (res.status === "timeout") toast(tr("lan.connectTimeout"), "info");
    } catch { /* error state handled by hook */ }
  };

  const handleLegacyPinSubmit = async () => {
    if (!legacyPinPeer || legacyPinCode.trim().length !== 4 || lan.busy) return;
    const peer = legacyPinPeer;
    const code = legacyPinCode.trim();
    setLegacyPinPeer(null);
    setLegacyPinCode("");
    try {
      await lan.connectPeer(peer, { code });
    } catch { /* error state handled by hook */ }
  };

  const handleRespondIncoming = async (accept: boolean) => {
    if (respondingIncoming) return;
    setRespondingIncoming(true);
    try {
      await lan.respondIncoming(accept, rememberIncoming);
    } finally {
      setRespondingIncoming(false);
    }
  };

  const handleManualConnect = async () => {
    const raw = manualAddr.trim();
    if (!raw || lan.busy) return;
    try {
      const res = await lan.connectManualOrQr(raw, {
        code: manualCode.trim() || undefined,
      });
      if (res.status === "connected") {
        setManualAddr("");
        setManualCode("");
      } else if (res.status === "rejected") {
        toast(tr("lan.connectRejected"), "info");
      } else if (res.status === "timeout") {
        toast(tr("lan.connectTimeout"), "info");
      }
    } catch { /* error surfaced via lan.error */ }
  };

  const handleQrImagePick = async (file: File | undefined) => {
    if (!file) return;
    try {
      const decoded = await decodeQrFromFile(file);
      if (!decoded) {
        toast(tr("tvSync.noQrCodeDetectedInImage"), "info");
        return;
      }
      const res = await lan.connectManualOrQr(decoded);
      if (res.status === "rejected") toast(tr("lan.connectRejected"), "info");
      else if (res.status === "timeout") toast(tr("lan.connectTimeout"), "info");
    } catch {
      toast(tr("tvSync.noQrCodeDetectedInImage"), "info");
    } finally {
      if (imageInputRef.current) imageInputRef.current.value = "";
    }
  };

  const handlePushSources = async () => {
    if (!selectedSendIds.length || lan.busy) return;
    try {
      const report = await lan.pushSources(selectedSendIds, {
        overwriteConflicts,
        activateFirstIfNone: true,
      });
      if (report.imported.length > 0) {
        toast(tr("lan.sourcesSent", report.imported.length), "ok");
      } else if (report.failed.length > 0) {
        toast(report.failed.map((f) => `${f.id}: ${f.error}`).join("；"), "info");
      } else {
        toast(tr("lan.syncComplete"), "info");
      }
    } catch { /* surfaced via lan.error */ }
  };

  const handlePullSources = async () => {
    if (!selectedPullIds.length || lan.busy) return;
    try {
      const report = await lan.pullSources(selectedPullIds, { overwriteConflicts });
      if (report.imported.length === 0 && report.failed.length > 0) {
        toast(report.failed.map((f) => `${f.id}: ${f.error}`).join("；"), "info");
      } else if (report.imported.length === 0) {
        toast(tr("lan.syncComplete"), "info");
      }
    } catch { /* surfaced via lan.error */ }
  };

  const handleSyncData = async () => {
    if (lan.busy) return;
    const includeLibraries = !favoritesUnknown && syncLibrary;
    const includeSourceOrg = lan.activeSession?.peer.edition === "standard" && syncSourceOrg;
    if (!includeLibraries && !syncContentPrefs && !includeSourceOrg && !syncPlaybackPrefs) return;
    try {
      await lan.syncSelected({
        libraries: includeLibraries,
        contentPrefs: syncContentPrefs,
        sourceOrg: includeSourceOrg,
        playbackPrefs: syncPlaybackPrefs,
      });
    } catch { /* surfaced via lan.error */ }
  };

  const handleCopyAddress = async () => {
    if (!lan.sessionInfo?.ip || !lan.sessionInfo?.port) return;
    const addr = `http://${lan.sessionInfo.ip}:${lan.sessionInfo.port}`;
    try {
      await copyText(addr);
      toast(tr("lan.addressCopied"), "ok");
    } catch {
      toast(tr("common.copyFailed"), "info");
    }
  };

  const onlinePeers = useMemo(() => lan.peers.filter((p) => p.online), [lan.peers]);
  const offlinePairedPeers = useMemo(() => lan.peers.filter((p) => !p.online && p.paired), [lan.peers]);

  const currentDeviceName = lan.config?.deviceName || lan.sessionInfo?.deviceName || defaultStandardDeviceName();
  const allowBackground = lan.config?.allowBackground ?? lan.sessionInfo?.allowBackground ?? false;
  const localAddress = lan.sessionInfo?.ip && lan.sessionInfo?.port
    ? `http://${lan.sessionInfo.ip}:${lan.sessionInfo.port}`
    : "";

  const currentSourceList: LanCatalogItem[] = useMemo(() => {
    if (!lan.catalog) return [];
    return sourceDirection === "send" ? lan.catalog.localSources : lan.catalog.peerSources;
  }, [lan.catalog, sourceDirection]);

  const currentSelectedIds = sourceDirection === "send" ? selectedSendIds : selectedPullIds;
  const setCurrentSelectedIds = sourceDirection === "send" ? setSelectedSendIds : setSelectedPullIds;
  const allCurrentSelected =
    currentSourceList.length > 0 && currentSourceList.every((item) => currentSelectedIds.includes(item.id));

  const toggleSourceId = (id: string) => {
    setCurrentSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const toggleSelectAllSources = () => {
    if (allCurrentSelected) {
      setCurrentSelectedIds([]);
    } else {
      setCurrentSelectedIds(currentSourceList.map((item) => item.id));
    }
  };

  const canRunSync =
    (!favoritesUnknown && syncLibrary) ||
    syncContentPrefs ||
    (lan.activeSession?.peer.edition === "standard" && syncSourceOrg) ||
    syncPlaybackPrefs;

  const renderPeerRow = (peer: LanDiscoveredPeer) => {
    const key = peer.deviceId || peer.pairId || `${peer.ip}:${peer.port}`;
    const isConnected = Boolean(
      lan.activeSession &&
      ((peer.deviceId && lan.activeSession.peer.deviceId === peer.deviceId) ||
        (peer.pairId && lan.activeSession.pairId === peer.pairId)),
    );
    const lastSyncText = peer.paired ? formatLastSync(peer.lastSyncedAt) : "";
    return (
      <div
        key={key}
        className={`lan-peer-row${isConnected ? " is-connected" : ""}${peer.online ? "" : " is-offline"}`}
      >
        <button
          type="button"
          disabled={!peer.online || lan.busy}
          onClick={() => void handlePeerClick(peer)}
          className="lan-peer-main pressable"
        >
          <span className={`lan-device-icon${isConnected ? " is-active" : ""}`}>
            <LanDeviceKindIcon kind={peer.kind} size={18} />
          </span>
          <span className="lan-peer-copy">
            <span className="lan-peer-title-row">
              <span className="lan-peer-name">{peer.name}</span>
              <span className="lan-badge">{deviceKindLabel(peer.kind)}</span>
              {peer.protocolVersion === 1 && <span className="lan-badge is-legacy">{tr("lan.legacyTv")}</span>}
              {isConnected ? (
                <span className="lan-badge is-connected">{tr("lan.statusConnected")}</span>
              ) : peer.paired ? (
                <span className="lan-badge is-paired">{tr("lan.statusPaired")}</span>
              ) : null}
            </span>
            <span className="lan-peer-sub">
              <span className={`lan-dot${peer.online ? " is-online" : ""}`} aria-hidden="true" />
              <span>{peer.ip}</span>
              {lastSyncText && <span>· {lastSyncText}</span>}
            </span>
          </span>
        </button>

        <div className="lan-peer-actions">
          {peer.online && !isConnected && (
            <Button
              type="button"
              variant="secondary"
              disabled={lan.busy}
              onClick={() => void handlePeerClick(peer)}
              className="lan-btn-compact"
            >
              {tr("lan.connect")}
            </Button>
          )}
          {peer.paired && peer.pairId && (
            <Button
              type="button"
              disabled={lan.busy}
              onClick={() => setUnpairTarget({ pairId: peer.pairId!, name: peer.name })}
              className="lan-btn-danger-ghost"
            >
              {tr("lan.unpair")}
            </Button>
          )}
        </div>
      </div>
    );
  };

  const connectedActionCard = lan.activeSession ? (
    <section className="lan-card" aria-label={tr("lan.connectedTo", lan.activeSession.peer.name)}>
      <div className="lan-session-header">
        <div className="lan-session-peer">
          <span className="lan-device-icon is-active">
            <LanDeviceKindIcon kind={lan.activeSession.peer.kind} size={18} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="lan-session-title">
              {tr("lan.connectedTo", lan.activeSession.peer.name)}
            </div>
            <div className="lan-peer-sub">
              <span className="lan-dot is-online" aria-hidden="true" />
              <span>{deviceKindLabel(lan.activeSession.peer.kind)}</span>
              <span>· {lan.activeSession.peer.ip}</span>
            </div>
          </div>
        </div>
        <Button
          type="button"
          variant="secondary"
          disabled={lan.busy}
          onClick={() => void lan.disconnect()}
          className="lan-btn-compact"
        >
          {tr("lan.disconnect")}
        </Button>
      </div>

      <SegmentedControl
        aria-label={tr("lan.title")}
        activeIndex={actionTab === "sources" ? 0 : 1}
      >
        <Button
          type="button"
          aria-pressed={actionTab === "sources"}
          onClick={() => setActionTab("sources")}
        >
          {tr("nav.sources")}
        </Button>
        <Button
          type="button"
          aria-pressed={actionTab === "sync"}
          onClick={() => setActionTab("sync")}
        >
          {tr("lan.syncData")}
        </Button>
      </SegmentedControl>

      {actionTab === "sources" ? (
        <div className="flex flex-col gap-3">
          <div className="lan-source-toolbar">
            <SegmentedControl
              className="flex-1 min-w-0"
              aria-label={tr("nav.sources")}
              activeIndex={sourceDirection === "send" ? 0 : 1}
            >
              <Button
                type="button"
                aria-pressed={sourceDirection === "send"}
                onClick={() => setSourceDirection("send")}
              >
                {tr("lan.sendSources")}
              </Button>
              <Button
                type="button"
                aria-pressed={sourceDirection === "pull"}
                onClick={() => setSourceDirection("pull")}
              >
                {tr("lan.pullSources")}
              </Button>
            </SegmentedControl>
            <Button
              type="button"
              variant="secondary"
              disabled={lan.busy}
              onClick={() => void lan.loadCatalog()}
              aria-label={tr("lan.refresh")}
              className="ios-icon-button"
            >
              <IRefresh size={15} />
            </Button>
          </div>

          {!lan.catalog ? (
            <div className="lan-empty-box">
              <Loader label={tr("lan.receiving")} />
            </div>
          ) : currentSourceList.length === 0 ? (
            <div className="lan-empty-box">
              <div className="lan-empty-text">{tr("lan.noSourcesAvailable")}</div>
            </div>
          ) : (
            <>
              <div className="lan-source-toolbar">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={lan.busy}
                  onClick={toggleSelectAllSources}
                  className="lan-btn-compact"
                >
                  {allCurrentSelected ? tr("lan.deselectAll") : tr("lan.selectAll")}
                </Button>
                <label className={`inline-flex items-center gap-2 text-[12.5px] text-mut cursor-pointer ${isMobile ? "min-h-11" : "min-h-[36px]"}`}>
                  <SourceCheckbox
                    checked={overwriteConflicts}
                    disabled={lan.busy}
                    onChange={(e) => setOverwriteConflicts(e.target.checked)}
                  />
                  <span>{tr("lan.overwriteConflicts")}</span>
                </label>
              </div>

              <div className="lan-source-list">
                {currentSourceList.map((item) => {
                  const checked = currentSelectedIds.includes(item.id);
                  return (
                    <label key={item.id} className="lan-check-row">
                      <SourceCheckbox
                        checked={checked}
                        disabled={lan.busy}
                        onChange={() => toggleSourceId(item.id)}
                      />
                      <span className="lan-check-copy">
                        <span className="lan-check-title">
                          <span className="truncate">{item.name}</span>
                          <span className="text-[11.5px] font-mono text-mut">v{item.version}</span>
                        </span>
                      </span>
                      <span className={`lan-badge is-${item.statusWithPeer}`}>
                        {catalogStatusLabel(item.statusWithPeer)}
                      </span>
                    </label>
                  );
                })}
              </div>

              <Button
                type="button"
                variant="primary"
                disabled={lan.busy || currentSelectedIds.length === 0}
                onClick={() => void (sourceDirection === "send" ? handlePushSources() : handlePullSources())}
                className="lan-action-btn w-full"
              >
                {lan.busy && <Loader className="w-4 h-4" />}
                <span>
                  {sourceDirection === "send"
                    ? tr("lan.sendSelectedSources", selectedSendIds.length)
                    : tr("lan.pullSelectedSources", selectedPullIds.length)}
                </span>
              </Button>
            </>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          <div className={`lan-check-row${favoritesUnknown ? " is-disabled" : ""}`}>
            <label className="flex items-center gap-2.5 flex-1 min-w-0 cursor-pointer">
              <SourceCheckbox
                checked={!favoritesUnknown && syncLibrary}
                disabled={lan.busy || favoritesUnknown}
                onChange={(e) => setSyncLibrary(e.target.checked)}
              />
              <span className="lan-check-copy">
                <span className="lan-check-title">{tr("lan.syncLibrary")}</span>
                {favoritesUnknown ? (
                  <span className="lan-check-sub text-danger">{tr("lan.favoritesUnknownHint")}</span>
                ) : user && syncLibrary ? (
                  <span className="lan-check-sub">{tr("lan.loggedInAccountHint")}</span>
                ) : null}
              </span>
            </label>
            {favoritesUnknown && (
              <Button
                type="button"
                variant="secondary"
                disabled={lan.busy}
                onClick={() => void syncAccount().catch(() => {})}
                className="lan-btn-compact shrink-0"
              >
                {tr("lan.refresh")}
              </Button>
            )}
          </div>

          <label className="lan-check-row">
            <SourceCheckbox
              checked={syncContentPrefs}
              disabled={lan.busy}
              onChange={(e) => setSyncContentPrefs(e.target.checked)}
            />
            <span className="lan-check-copy">
              <span className="lan-check-title">{tr("lan.syncContentPrefs")}</span>
            </span>
          </label>

          {lan.activeSession.peer.edition === "standard" && (
            <label className="lan-check-row">
              <SourceCheckbox
                checked={syncSourceOrg}
                disabled={lan.busy}
                onChange={(e) => setSyncSourceOrg(e.target.checked)}
              />
              <span className="lan-check-copy">
                <span className="lan-check-title">{tr("lan.syncSourceOrg")}</span>
              </span>
            </label>
          )}

          <label className="lan-check-row">
            <SourceCheckbox
              checked={syncPlaybackPrefs}
              disabled={lan.busy}
              onChange={(e) => setSyncPlaybackPrefs(e.target.checked)}
            />
            <span className="lan-check-copy">
              <span className="lan-check-title">{tr("lan.syncPlaybackPrefs")}</span>
            </span>
          </label>

          <Button
            type="button"
            variant="primary"
            disabled={lan.busy || !canRunSync}
            onClick={() => void handleSyncData()}
            className="lan-action-btn w-full mt-1"
          >
            {lan.busy && <Loader className="w-4 h-4" />}
            <span>{lan.busy ? tr("lan.syncing") : tr("lan.startSync")}</span>
          </Button>
        </div>
      )}
    </section>
  ) : null;

  const fallbackCard = (
    <section className="lan-card" aria-label={tr("lan.qrAndManual")}>
      <div className="lan-section-head">
        <h3 className="lan-section-title">{tr("lan.qrAndManual")}</h3>
      </div>

      {lan.sessionInfo?.qrUrl && (
        <div className="lan-qr-card">
          <div className="lan-qr-pad">
            <QrCode
              value={lan.sessionInfo.qrUrl}
              size={168}
              quietZone={2}
              ariaLabel={tr("lan.myQrCode")}
            />
          </div>
          {lan.sessionInfo.pairCode && (
            <div className="lan-pair-code-pill">
              <span className="text-[12px] font-semibold text-mut">{tr("lan.pairCode")}</span>
              <span className="lan-pair-code-digits">{formatSasCode(lan.sessionInfo.pairCode)}</span>
            </div>
          )}
          {localAddress && (
            <div className="lan-address-row">
              <span className="lan-address-text select-text">{localAddress}</span>
              <Button
                type="button"
                variant="secondary"
                onClick={() => void handleCopyAddress()}
                className="lan-btn-compact"
              >
                {tr("lan.copyAddress")}
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="lan-fallback-actions">
        {isMobile && (
          <Button
            type="button"
            variant="secondary"
            disabled={lan.busy}
            onClick={() => setCameraScanOpen(true)}
            className="lan-action-btn"
          >
            <IScan size={15} />
            <span>{tr("lan.scanQr")}</span>
          </Button>
        )}
        <Button
          type="button"
          variant="secondary"
          disabled={lan.busy}
          onClick={() => imageInputRef.current?.click()}
          className="lan-action-btn"
        >
          <IScan size={15} />
          <span>{tr("lan.scanFromImage")}</span>
        </Button>
        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => void handleQrImagePick(e.target.files?.[0])}
        />
      </div>

      <form
        className="lan-manual-form"
        onSubmit={(e) => {
          e.preventDefault();
          void handleManualConnect();
        }}
      >
        <div className="lan-section-title">{tr("lan.manualConnect")}</div>
        <div className="lan-manual-inputs">
          <Input
            aria-label={tr("lan.manualConnect")}
            placeholder={tr("lan.addressPlaceholder")}
            value={manualAddr}
            onChange={(e) => setManualAddr(e.target.value)}
            className="lan-manual-addr"
          />
          <Input
            aria-label={tr("lan.pairCode")}
            placeholder={tr("lan.pairCodePlaceholder")}
            inputMode="numeric"
            maxLength={4}
            value={manualCode}
            onChange={(e) => setManualCode(e.target.value.replace(/\D/g, "").slice(0, 4))}
            className="lan-manual-code"
          />
        </div>
        <Button
          type="submit"
          variant="primary"
          disabled={lan.busy || !manualAddr.trim()}
          className="lan-action-btn w-full"
        >
          {lan.busy && <Loader className="w-4 h-4" />}
          <span>{tr("lan.connect")}</span>
        </Button>
      </form>

      <div className="text-[12px] text-mut leading-relaxed">{tr("lan.apIsolationHint")}</div>
    </section>
  );

  const mainBody = (
    <div className={`lan-root${embedded ? " is-embedded" : ""}`}>
      {!embedded && (
        <DialogHeader
          title={tr("lan.title")}
          onClose={onClose}
          actions={
            <div className="flex items-center gap-2">
              {isMobile && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={lan.busy}
                  onClick={() => setCameraScanOpen(true)}
                  aria-label={tr("lan.scanQr")}
                  className="ios-icon-button"
                >
                  <IScan size={16} />
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                disabled={refreshing || lan.busy}
                onClick={() => void handleRefresh()}
                aria-label={tr("lan.refresh")}
                className="ios-icon-button"
              >
                <IRefresh size={16} />
              </Button>
            </div>
          }
        />
      )}

      <div className="lan-scroll-body">
        {lan.sessionInfo?.localNetworkError && (
          <div role="alert" className="lan-banner is-warn">
            <div className="flex flex-col gap-1 min-w-0">
              <div className="font-semibold">{tr("lan.localNetworkRestricted")}</div>
              <div className="text-[12px] text-mut">{tr("lan.apIsolationHint")}</div>
            </div>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setFallbackOpen(true)}
              className="lan-btn-compact shrink-0"
            >
              {tr("lan.qrAndManual")}
            </Button>
          </div>
        )}

        {lan.error && (
          <div role="alert" className="lan-banner is-error">
            <span className="break-words">{lan.error}</span>
            <Button
              type="button"
              variant="secondary"
              onClick={lan.clearError}
              className="lan-btn-compact shrink-0"
            >
              {tr("common.close")}
            </Button>
          </div>
        )}

        {(receivingNotice || lan.notice) && (
          <div role="status" className="lan-banner is-ok">
            <span className="inline-flex items-center gap-1.5">
              <ICheck size={15} className="text-mint shrink-0" />
              <span>{receivingNotice || lan.notice}</span>
            </span>
            <Button
              type="button"
              variant="secondary"
              onClick={() => { setReceivingNotice(""); lan.clearNotice(); }}
              className="lan-btn-compact shrink-0"
            >
              {tr("common.close")}
            </Button>
          </div>
        )}

        <div className="lan-grid">
          <div className="lan-col">
            {/* 1. Identity Bar & Background Toggle */}
            <section className="lan-card" aria-label={tr("lan.thisDevice")}>
              {editingName ? (
                <form
                  className="lan-name-edit-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSaveName();
                  }}
                >
                  <Input
                    aria-label={tr("lan.deviceName")}
                    value={nameDraft}
                    maxLength={32}
                    onChange={(e) => setNameDraft(e.target.value)}
                    autoFocus
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={savingConfig || !nameDraft.trim()}
                    className="lan-btn-compact"
                  >
                    {tr("lan.save")}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={savingConfig}
                    onClick={() => setEditingName(false)}
                    className="lan-btn-compact"
                  >
                    {tr("lan.cancel")}
                  </Button>
                </form>
              ) : (
                <div className="lan-identity-row">
                  <span className="lan-device-icon is-active">
                    <LanDeviceKindIcon kind={standardDeviceKind()} size={19} />
                  </span>
                  <div className="lan-identity-meta">
                    <div className="lan-identity-name-row">
                      <span className="lan-identity-name">{currentDeviceName}</span>
                      <span className="lan-badge">{tr("lan.thisDevice")}</span>
                      <span className="lan-badge">{deviceKindLabel(standardDeviceKind())}</span>
                    </div>
                    <div className="lan-identity-sub">
                      <span
                        className={`lan-dot${lan.sessionInfo?.ip ? " is-online" : ""}`}
                        aria-hidden="true"
                      />
                      <span>{lan.sessionInfo?.ip || tr("lan.statusOnline")}</span>
                    </div>
                  </div>
                  <div className="lan-identity-actions">
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={savingConfig}
                      onClick={() => {
                        setNameDraft(currentDeviceName);
                        setEditingName(true);
                      }}
                      className="lan-btn-compact"
                    >
                      {tr("lan.editName")}
                    </Button>
                    {embedded && (
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={refreshing || lan.busy}
                        onClick={() => void handleRefresh()}
                        aria-label={tr("lan.refresh")}
                        className="lan-btn-compact"
                      >
                        <IRefresh size={14} />
                        <span>{tr("lan.refresh")}</span>
                      </Button>
                    )}
                  </div>
                </div>
              )}

              <div className="lan-bg-toggle-row">
                <div className="lan-bg-toggle-copy">
                  <div className="lan-bg-toggle-title">{tr("lan.backgroundSyncTitle")}</div>
                  <div className="lan-bg-toggle-hint">{tr("lan.backgroundSyncHint")}</div>
                </div>
                <Toggle
                  on={allowBackground}
                  disabled={savingConfig}
                  onChange={(on) => void handleToggleBackground(on)}
                  label={tr("lan.backgroundSyncTitle")}
                />
              </div>
            </section>

            {/* On mobile, surface the connected action panel right below identity when active */}
            {isMobile && connectedActionCard}

            {/* 2. Live Peer List */}
            <section className="lan-card" aria-label={tr("lan.sectionNearby")}>
              <div className="lan-section-head">
                <h3 className="lan-section-title">{tr("lan.sectionNearby")}</h3>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => setFallbackOpen((prev) => !prev)}
                  className="lan-btn-compact"
                >
                  {tr("lan.cannotFindDevice")}
                </Button>
              </div>

              {onlinePeers.length === 0 && offlinePairedPeers.length === 0 ? (
                <div className="lan-empty-box">
                  <div className="lan-empty-text">{tr("lan.emptyHint")}</div>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setFallbackOpen(true)}
                    className="lan-btn-compact"
                  >
                    {tr("lan.qrAndManual")}
                  </Button>
                </div>
              ) : (
                <>
                  {onlinePeers.length > 0 ? (
                    <div className="lan-peer-list">{onlinePeers.map(renderPeerRow)}</div>
                  ) : (
                    <div className="lan-empty-box">
                      <div className="lan-empty-text">{tr("lan.emptyHint")}</div>
                    </div>
                  )}

                  {offlinePairedPeers.length > 0 && (
                    <div className="flex flex-col gap-2 pt-2 border-t border-[var(--ios-edge)]">
                      <h3 className="lan-section-title">{tr("lan.sectionPairedOffline")}</h3>
                      <div className="lan-peer-list">{offlinePairedPeers.map(renderPeerRow)}</div>
                    </div>
                  )}
                </>
              )}
            </section>
          </div>

          <div className="lan-col">
            {!isMobile && connectedActionCard}
            {(fallbackOpen || (!isMobile && !lan.activeSession)) && fallbackCard}
          </div>
        </div>
      </div>
    </div>
  );

  const subOverlays = (
    <>
      {/* Outgoing 4-digit SAS Modal */}
      <Modal
        open={open && lan.outgoingSas !== null}
        onClose={() => void lan.cancelConnect()}
        label={tr("lan.waitingConfirmation")}
        width={400}
      >
        {lan.outgoingSas && (
          <>
            <DialogHeader
              title={tr("lan.waitingConfirmation")}
              onClose={() => void lan.cancelConnect()}
            />
            <div className="lan-sas-body">
              <div className="text-[14px] font-semibold text-on">{lan.outgoingSas.peerName}</div>
              <div className="lan-sas-label">{tr("lan.verifyCode")}</div>
              <div className="lan-sas-code">{formatSasCode(lan.outgoingSas.sas)}</div>
              <div className="lan-sas-hint">{tr("lan.verifyCodeHint")}</div>
              <Loader label={tr("lan.waitingConfirmation")} />
              <div className="lan-sas-actions">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => void lan.cancelConnect()}
                >
                  {tr("lan.cancel")}
                </Button>
              </div>
            </div>
          </>
        )}
      </Modal>

      {/* Incoming Pairing Request + 4-digit SAS Modal */}
      <Modal
        open={open && lan.incomingRequest !== null}
        onClose={() => { if (!respondingIncoming) void handleRespondIncoming(false); }}
        label={lan.incomingRequest ? tr("lan.incomingRequestTitle", lan.incomingRequest.fromName) : tr("lan.title")}
        width={420}
        dismissible={!respondingIncoming}
      >
        {lan.incomingRequest && (
          <>
            <DialogHeader
              title={tr("lan.incomingRequestTitle", lan.incomingRequest.fromName)}
              onClose={() => void handleRespondIncoming(false)}
              closeDisabled={respondingIncoming}
            />
            <div className="lan-sas-body">
              <div className="flex items-center justify-center gap-2">
                <span className="lan-badge">{deviceKindLabel(lan.incomingRequest.fromKind)}</span>
                <span className="text-[12.5px] text-mut font-mono">{lan.incomingRequest.ip}</span>
              </div>
              <div className="lan-sas-label">{tr("lan.verifyCode")}</div>
              <div className="lan-sas-code">{formatSasCode(lan.incomingRequest.sas)}</div>
              <div className="lan-sas-hint">{tr("lan.verifyCodeHint")}</div>
              <label className="lan-sas-remember">
                <SourceCheckbox
                  checked={rememberIncoming}
                  disabled={respondingIncoming}
                  onChange={(e) => setRememberIncoming(e.target.checked)}
                />
                <span>{tr("lan.rememberDevice")}</span>
              </label>
              <div className="lan-sas-actions">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={respondingIncoming}
                  onClick={() => void handleRespondIncoming(false)}
                >
                  {tr("lan.reject")}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  disabled={respondingIncoming}
                  onClick={() => void handleRespondIncoming(true)}
                >
                  {tr("lan.allow")}
                </Button>
              </div>
            </div>
          </>
        )}
      </Modal>

      {/* Legacy v1 TV 4-digit PIN Modal */}
      <Modal
        open={open && legacyPinPeer !== null}
        onClose={() => setLegacyPinPeer(null)}
        label={legacyPinPeer?.name || tr("lan.legacyTv")}
        width={400}
      >
        {legacyPinPeer && (
          <>
            <DialogHeader title={legacyPinPeer.name} onClose={() => setLegacyPinPeer(null)} />
            <form
              className="lan-sas-body"
              onSubmit={(e) => {
                e.preventDefault();
                void handleLegacyPinSubmit();
              }}
            >
              <div className="lan-sas-hint">{tr("lan.legacyCodePrompt")}</div>
              <Input
                aria-label={tr("lan.pairCode")}
                placeholder={tr("lan.pairCodePlaceholder")}
                inputMode="numeric"
                maxLength={4}
                value={legacyPinCode}
                onChange={(e) => setLegacyPinCode(e.target.value.replace(/\D/g, "").slice(0, 4))}
                className="lan-manual-code w-full"
                autoFocus
              />
              <div className="lan-sas-actions">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => setLegacyPinPeer(null)}
                >
                  {tr("lan.cancel")}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={legacyPinCode.trim().length !== 4 || lan.busy}
                >
                  {tr("lan.connect")}
                </Button>
              </div>
            </form>
          </>
        )}
      </Modal>

      {/* Unpair Confirmation Dialog */}
      <ConfirmDialog
        open={open && unpairTarget !== null}
        onClose={() => { if (!unpairBusy) setUnpairTarget(null); }}
        title={tr("lan.unpair")}
        body={unpairTarget ? tr("lan.unpairConfirm", unpairTarget.name) : ""}
        confirmLabel={tr("lan.unpair")}
        danger
        busy={unpairBusy}
        onConfirm={async () => {
          if (!unpairTarget) return;
          setUnpairBusy(true);
          try {
            await lan.unpairPeer(unpairTarget.pairId);
            setUnpairTarget(null);
            toast(tr("tv.unpaired"), "info");
          } catch (err) {
            toast(err instanceof Error ? err.message : String(err || tr("common.failed")), "info");
          } finally {
            setUnpairBusy(false);
          }
        }}
      />

      {/* Mobile Camera QR Scanner delegation */}
      {open && isMobile && cameraScanOpen && (
        <Suspense fallback={null}>
          <TvQrSyncModal
            open={cameraScanOpen}
            initialView="scan"
            onClose={() => setCameraScanOpen(false)}
            onLanTarget={(raw) => {
              setCameraScanOpen(false);
              void lan.connectManualOrQr(raw).then((res) => {
                if (res.status === "rejected") toast(tr("lan.connectRejected"), "info");
                else if (res.status === "timeout") toast(tr("lan.connectTimeout"), "info");
              }).catch(() => {});
            }}
            onSuccess={() => {
              notifyLanSourceChanged();
              refreshSourceState();
              onSourcesChanged?.();
            }}
          />
        </Suspense>
      )}
    </>
  );

  if (embedded) {
    return open ? (
      <>
        {mainBody}
        {subOverlays}
      </>
    ) : null;
  }

  if (isMobile) {
    return (
      <>
        <Sheet
          open={open && !cameraScanOpen}
          onClose={() => onClose?.()}
          label={tr("lan.title")}
          avoidNativeKeyboard
        >
          {mainBody}
        </Sheet>
        {subOverlays}
      </>
    );
  }

  return (
    <>
      <Modal
        open={open}
        onClose={() => onClose?.()}
        label={tr("lan.title")}
        width={880}
      >
        {mainBody}
      </Modal>
      {subOverlays}
    </>
  );
}
