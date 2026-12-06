import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  isMobile,
  platform,
  type TvBidirectionalSyncResult,
  type TvSyncData,
} from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import { N_, tr, trDynamic } from "../../shared/i18n";
import { copyText } from "../../shared/lib/clipboard";
import { decodeQrFromFile } from "../../shared/lib/qrDecode";
import {
  applyIncomingSourceOrganization,
  exportSourceOrganizationMap,
} from "../../shared/lan/merge";
import type {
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
import { IRefresh } from "../../shared/ui/icons";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { ConfirmDialog, DialogHeader, Modal, Sheet, Toggle } from "../../shared/ui/ui";
import LanActionDock from "./lan/LanActionDock";
import LanFallbackSheet from "./lan/LanFallbackSheet";
import LanPeerMenu from "./lan/LanPeerMenu";
import LanSpace, { lanPeerKey } from "./lan/LanSpace";
import { deviceKindLabel } from "./LanHandoffModal";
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

function formatSasCode(raw: string): string {
  return raw.replace(/\s+/g, "").split("").join(" ");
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

/** Seconds without any nearby device before the network-isolation hint appears. */
const DISCOVERY_HINT_DELAY_MS = 8000;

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

  const [savingConfig, setSavingConfig] = useState(false);
  const [rememberIncoming, setRememberIncoming] = useState(true);
  const [respondingIncoming, setRespondingIncoming] = useState(false);
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [cameraScanOpen, setCameraScanOpen] = useState(false);
  const [legacyPinPeer, setLegacyPinPeer] = useState<LanDiscoveredPeer | null>(null);
  const [legacyPinCode, setLegacyPinCode] = useState("");
  const [menuPeer, setMenuPeer] = useState<LanDiscoveredPeer | null>(null);
  const [unpairTarget, setUnpairTarget] = useState<{ pairId: string; name: string } | null>(null);
  const [unpairBusy, setUnpairBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [discoveryStale, setDiscoveryStale] = useState(false);

  const consumedTargetRef = useRef<string | null>(null);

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
    toast(summary, "ok");
    return summary;
  }, [installedIds, activeSource?.id, accountScope, mergePeerLibraries, setPreferHevc, toast]);

  const handleSourcesChanged = useCallback(async (ev?: { importedCount: number; fromName?: string }) => {
    notifyLanSourceChanged();
    refreshSourceState();
    onSourcesChanged?.();
    if (ev && ev.importedCount > 0) {
      toast(tr("lan.sourcesImported", ev.importedCount), "ok");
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
      : tr("tvSync.syncedWith", trDynamic(res.tvName));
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

  const onlinePeers = useMemo(() => lan.peers.filter((p) => p.online), [lan.peers]);
  const offlinePairedPeers = useMemo(() => lan.peers.filter((p) => !p.online && p.paired), [lan.peers]);
  const activeSession = lan.activeSession;

  const isConnected = useCallback((peer: LanDiscoveredPeer) => Boolean(
    activeSession &&
    ((peer.deviceId && activeSession.peer.deviceId === peer.deviceId) ||
      (peer.pairId && activeSession.pairId === peer.pairId)),
  ), [activeSession]);

  // Reset transient UI when the page closes.
  useEffect(() => {
    if (open) return;
    setLegacyPinPeer(null);
    setLegacyPinCode("");
    setMenuPeer(null);
    setUnpairTarget(null);
    setFallbackOpen(false);
    setCameraScanOpen(false);
    consumedTargetRef.current = null;
  }, [open]);

  useEffect(() => {
    if (lan.incomingRequest) {
      setRememberIncoming(lan.incomingRequest.wantRemember ?? true);
    }
  }, [lan.incomingRequest]);

  // The isolation hint only appears after a quiet period with no device in sight.
  const sessionReady = Boolean(lan.sessionInfo);
  const nothingFound = onlinePeers.length === 0;
  useEffect(() => {
    setDiscoveryStale(false);
    if (!open || !sessionReady || !nothingFound) return undefined;
    const timer = window.setTimeout(() => setDiscoveryStale(true), DISCOVERY_HINT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [open, sessionReady, nothingFound]);

  // Auto-connect if launched with an initial QR / manual target.
  useEffect(() => {
    if (!open || !initialTarget || !lan.sessionInfo) return;
    if (consumedTargetRef.current === initialTarget) return;
    consumedTargetRef.current = initialTarget;
    void lan.connectManualOrQr(initialTarget).then((res) => {
      if (res.status === "rejected") toast(tr("lan.connectRejected"), "info");
      else if (res.status === "timeout") toast(tr("lan.connectTimeout"), "info");
    }).catch(() => {});
  }, [open, initialTarget, lan.sessionInfo, lan.connectManualOrQr, toast]);

  const reportConnect = (status: string) => {
    if (status === "rejected") toast(tr("lan.connectRejected"), "info");
    else if (status === "timeout") toast(tr("lan.connectTimeout"), "info");
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await lan.refresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleRename = async (name: string): Promise<boolean> => {
    if (savingConfig) return false;
    setSavingConfig(true);
    try {
      await lan.updateConfig({ deviceName: name });
      return true;
    } catch (err) {
      toast(formatUserError(err, N_("common.failed")), "info");
      return false;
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
      toast(formatUserError(err, N_("common.failed")), "info");
    } finally {
      setSavingConfig(false);
    }
  };

  const handlePeerActivate = async (peer: LanDiscoveredPeer) => {
    if (isConnected(peer)) {
      setMenuPeer(peer);
      return;
    }
    if (lan.busy) return;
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
      reportConnect(res.status);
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

  const handleManualConnect = async (address: string, code: string): Promise<boolean> => {
    if (lan.busy) return false;
    try {
      const res = await lan.connectManualOrQr(address, { code: code || undefined });
      reportConnect(res.status);
      if (res.status === "connected") {
        setFallbackOpen(false);
        return true;
      }
    } catch { /* error surfaced via lan.error */ }
    return false;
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
      reportConnect(res.status);
      if (res.status === "connected") setFallbackOpen(false);
    } catch {
      toast(tr("tvSync.noQrCodeDetectedInImage"), "info");
    }
  };

  const handleCopyAddress = async () => {
    if (!lan.sessionInfo?.ip || !lan.sessionInfo?.port) return;
    try {
      await copyText(`http://${lan.sessionInfo.ip}:${lan.sessionInfo.port}`);
      toast(tr("lan.addressCopied"), "ok");
    } catch {
      toast(tr("common.copyFailed"), "info");
    }
  };

  const currentDeviceName = lan.config?.deviceName || lan.sessionInfo?.deviceName || defaultStandardDeviceName();
  const allowBackground = lan.config?.allowBackground ?? lan.sessionInfo?.allowBackground ?? false;
  const selfIp = lan.sessionInfo?.ip || "";
  const selfStatus = selfIp ? `${tr("lan.statusOnline")} · ${selfIp}` : tr("lan.statusOnline");
  const localNetworkError = trDynamic(lan.sessionInfo?.localNetworkError || "");
  const visibleError = lan.error && lan.error !== localNetworkError ? trDynamic(lan.error) : "";
  const showIsolationHint = !localNetworkError && discoveryStale && nothingFound;
  const activeMenuPeer = useMemo(() => {
    if (!menuPeer) return null;
    const key = lanPeerKey(menuPeer);
    return lan.peers.find((p) => lanPeerKey(p) === key) ?? menuPeer;
  }, [menuPeer, lan.peers]);
  const menuConnected = activeMenuPeer ? isConnected(activeMenuPeer) : false;

  const mainBody = (
    <div className={`lan-root${embedded ? " is-embedded" : ""}`}>
      {!embedded && (
        <DialogHeader
          title={tr("lan.title")}
          onClose={onClose}
          actions={
            <Button
              type="button"
              disabled={refreshing || lan.busy}
              onClick={() => void handleRefresh()}
              aria-label={tr("lan.refresh")}
              title={tr("lan.refresh")}
              className="ios-icon-button"
            >
              <IRefresh size={16} />
            </Button>
          }
        />
      )}

      <div className="lan-scroll-body">
        {localNetworkError && (
          <div role="alert" className="lan-banner is-warn">
            <span className="min-w-0">{tr("lan.localNetworkRestricted")}</span>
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

        {showIsolationHint && (
          <div role="status" className="lan-banner is-info">
            <span className="min-w-0">{tr("lan.apIsolationHint")}</span>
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

        {visibleError && (
          <div role="alert" className="lan-banner is-error">
            <span className="min-w-0 break-words">{visibleError}</span>
            <Button type="button" variant="secondary" onClick={lan.clearError} className="lan-btn-compact shrink-0">
              {tr("common.close")}
            </Button>
          </div>
        )}

        {lan.notice && (
          <div role="status" className="lan-banner is-ok">
            <span className="min-w-0">{lan.notice}</span>
            <Button type="button" variant="secondary" onClick={lan.clearNotice} className="lan-btn-compact shrink-0">
              {tr("common.close")}
            </Button>
          </div>
        )}

        <div className={`lan-layout${activeSession ? " has-dock" : ""}`}>
          <LanSpace
            selfName={currentDeviceName}
            selfKind={standardDeviceKind()}
            selfStatus={selfStatus}
            selfOnline={Boolean(selfIp)}
            renameBusy={savingConfig}
            onRename={handleRename}
            onlinePeers={onlinePeers}
            offlinePaired={offlinePairedPeers}
            isConnected={isConnected}
            busy={lan.busy}
            onActivate={(peer) => void handlePeerActivate(peer)}
            onMenu={setMenuPeer}
            onFindDevice={() => setFallbackOpen(true)}
            onRefresh={embedded ? () => void handleRefresh() : undefined}
            refreshing={refreshing || lan.busy}
            emptyHint={tr("lan.emptyHint")}
          />

          {activeSession && (
            <LanActionDock
              lan={lan}
              peer={activeSession.peer}
              loggedIn={Boolean(user)}
              favoritesUnknown={favoritesUnknown}
              onRefreshAccount={() => void syncAccount().catch(() => {})}
              onMenu={() => setMenuPeer(activeSession.peer)}
              toast={toast}
            />
          )}
        </div>

        <div className="ios-setting-group lan-bg-group">
          <div className="lan-bg-row">
            <div className="lan-bg-copy">
              <div className="lan-bg-title">{tr("lan.backgroundSyncTitle")}</div>
              <div className="lan-bg-hint">{tr("lan.backgroundSyncHint")}</div>
            </div>
            <Toggle
              on={allowBackground}
              disabled={savingConfig}
              onChange={(on) => void handleToggleBackground(on)}
              label={tr("lan.backgroundSyncTitle")}
            />
          </div>
        </div>
      </div>
    </div>
  );

  const subOverlays = (
    <>
      <LanFallbackSheet
        open={open && fallbackOpen}
        onClose={() => setFallbackOpen(false)}
        sessionInfo={lan.sessionInfo}
        busy={lan.busy}
        onManualConnect={handleManualConnect}
        onPickImage={handleQrImagePick}
        onScanCamera={isMobile ? () => { setFallbackOpen(false); setCameraScanOpen(true); } : undefined}
        onCopyAddress={() => void handleCopyAddress()}
      />

      <LanPeerMenu
        peer={open ? activeMenuPeer : null}
        connected={menuConnected}
        busy={lan.busy || unpairBusy}
        onClose={() => setMenuPeer(null)}
        onConnect={
          activeMenuPeer && !menuConnected && activeMenuPeer.paired && activeMenuPeer.ip && activeMenuPeer.port >= 1024
            ? () => {
              const target = activeMenuPeer;
              setMenuPeer(null);
              void handlePeerActivate(target);
            }
            : undefined
        }
        onDisconnect={() => {
          setMenuPeer(null);
          void lan.disconnect();
        }}
        onUnpair={() => {
          if (activeMenuPeer?.pairId) setUnpairTarget({ pairId: activeMenuPeer.pairId, name: activeMenuPeer.name });
          setMenuPeer(null);
        }}
      />

      {/* Outgoing 4-digit SAS */}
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
              <div className="text-[14px] font-semibold text-on">{trDynamic(lan.outgoingSas.peerName)}</div>
              <div className="lan-sas-label">{tr("lan.verifyCode")}</div>
              <div className="lan-sas-code">{formatSasCode(lan.outgoingSas.sas)}</div>
              <div className="lan-sas-hint">{tr("lan.verifyCodeHint")}</div>
              <Loader label={tr("lan.waitingConfirmation")} />
              <div className="lan-sas-actions">
                <Button type="button" variant="secondary" onClick={() => void lan.cancelConnect()}>
                  {tr("lan.cancel")}
                </Button>
              </div>
            </div>
          </>
        )}
      </Modal>

      {/* Incoming pairing request + 4-digit SAS */}
      <Modal
        open={open && lan.incomingRequest !== null}
        onClose={() => { if (!respondingIncoming) void handleRespondIncoming(false); }}
        label={lan.incomingRequest ? tr("lan.incomingRequestTitle", trDynamic(lan.incomingRequest.fromName)) : tr("lan.title")}
        width={420}
        dismissible={!respondingIncoming}
      >
        {lan.incomingRequest && (
          <>
            <DialogHeader
              title={tr("lan.incomingRequestTitle", trDynamic(lan.incomingRequest.fromName))}
              onClose={() => void handleRespondIncoming(false)}
              closeDisabled={respondingIncoming}
            />
            <div className="lan-sas-body">
              <div className="flex items-center justify-center gap-2">
                <span className="lan-badge">{deviceKindLabel(lan.incomingRequest.fromKind)}</span>
                <span className="text-[12.5px] text-mut tabular-nums">{lan.incomingRequest.ip}</span>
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

      {/* Legacy v1 TV 4-digit PIN */}
      <Modal
        open={open && legacyPinPeer !== null}
        onClose={() => setLegacyPinPeer(null)}
        label={legacyPinPeer?.name ? trDynamic(legacyPinPeer.name) : tr("lan.legacyTv")}
        width={400}
      >
        {legacyPinPeer && (
          <>
            <DialogHeader title={trDynamic(legacyPinPeer.name)} onClose={() => setLegacyPinPeer(null)} />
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
                <Button type="button" variant="secondary" onClick={() => setLegacyPinPeer(null)}>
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

      <ConfirmDialog
        open={open && unpairTarget !== null}
        onClose={() => { if (!unpairBusy) setUnpairTarget(null); }}
        title={tr("lan.unpair")}
        body={unpairTarget ? tr("lan.unpairConfirm", trDynamic(unpairTarget.name)) : ""}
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
            toast(formatUserError(err, N_("common.failed")), "info");
          } finally {
            setUnpairBusy(false);
          }
        }}
      />

      {open && isMobile && cameraScanOpen && (
        <Suspense fallback={null}>
          <TvQrSyncModal
            open={cameraScanOpen}
            initialView="scan"
            onClose={() => setCameraScanOpen(false)}
            onLanTarget={(raw) => {
              setCameraScanOpen(false);
              void lan.connectManualOrQr(raw).then((res) => reportConnect(res.status)).catch(() => {});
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
