import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  api,
  type InstalledSourceSummary,
  type TvBidirectionalSyncResult,
  type TvSyncData,
  type TvSyncEnvelope,
} from "../shared/api/api";
import { tr, trDynamic } from "../shared/i18n";
import type {
  LanCatalogItem,
  LanCatalogStatus,
  LanDeviceKind,
  LanDiscoveredPeer,
} from "../shared/lan/types";
import { useLanInterconnect } from "../shared/lan/useLanInterconnect";
import { isDemoOfflineSource } from "../shared/lib/demoSource";
import { useContentPreferences } from "../shared/model/contentPreferences";
import { autoLineEnabled } from "../shared/network/autoLine";
import QrCode from "../shared/ui/QrCode";
import { usePlaybackPreferences } from "./preferences";
import { useRemoteScope, type RemoteKey } from "./remote";
import { useTv } from "./TvProvider";
import { applyTvSyncEnvelope } from "./tvSync";
import { TvModal } from "./ui";

type Props = {
  compact?: boolean;
  onImported?: () => void;
  onMessage?: (msg: string) => void;
  onError?: (msg: string) => void;
};

type SessionSubView = "actions" | "pull";

const MANUAL_KEYS = [
  "1", "2", "3", ".",
  "4", "5", "6", ":",
  "7", "8", "9", "del",
  "0", ":17656", "clear",
] as const;

const LEGACY_CODE_KEYS = [
  "1", "2", "3",
  "4", "5", "6",
  "7", "8", "9",
  "clear", "0", "del",
] as const;

const NAME_KEYS = [
  "A", "B", "C", "D", "E", "F", "G", "H", "I",
  "J", "K", "L", "M", "N", "O", "P", "Q", "R",
  "S", "T", "U", "V", "W", "X", "Y", "Z", "0",
  "1", "2", "3", "4", "5", "6", "7", "8", "9",
  "-", "_", " ", "del", "clear",
] as const;

const isDigitKey = (key: RemoteKey): key is "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" =>
  key.length === 1 && key >= "0" && key <= "9";

function deviceKindLabel(kind: LanDeviceKind): string {
  if (kind === "phone") return tr("lan.devicePhone");
  if (kind === "desktop") return tr("lan.deviceDesktop");
  return tr("lan.deviceTv");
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

function formatSyncTime(ts?: number | null): string {
  if (!ts) return "";
  const secs = ts > 1_000_000_000_000 ? Math.floor(ts / 1000) : ts;
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - secs));
  if (diff < 60) return tr("tv.justNow");
  if (diff < 3600) return tr("tv.syncedMAgo", Math.floor(diff / 60));
  if (diff < 86400) return tr("tv.syncedHAgo", Math.floor(diff / 3600));
  return tr("tv.syncedDAgo", Math.floor(diff / 86400));
}

function formatLanError(err: unknown, fallback = tr("common.failed")): string {
  const raw = (err instanceof Error ? err.message : typeof err === "string" ? err : "")
    .replace(/^Error:\s*/i, "")
    .trim();
  return raw ? trDynamic(raw) : fallback;
}

function subnetPrefixOf(ip?: string | null): string {
  if (!ip) return "";
  const parts = ip.trim().split(".");
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.`;
  }
  return "";
}

function formatCodeDigits(code: string): string {
  return code.trim().split("").join(" ");
}

function peerStableKey(peer: LanDiscoveredPeer): string {
  return peer.deviceId || peer.pairId || `${peer.ip}:${peer.port}`;
}

export default function TvLanInterconnect({
  compact = false,
  onImported,
  onMessage,
  onError,
}: Props) {
  const tv = useTv();
  const prefs = useContentPreferences();
  const playback = usePlaybackPreferences();

  const [refreshing, setRefreshing] = useState(false);
  const [bgBusy, setBgBusy] = useState(false);
  const [rememberIncoming, setRememberIncoming] = useState(true);
  const [sessionModalOpen, setSessionModalOpen] = useState(false);
  const [sessionSubView, setSessionSubView] = useState<SessionSubView>("actions");
  const [sessionStatus, setSessionStatus] = useState("");
  const [sessionError, setSessionError] = useState("");
  const [overwriteConflicts, setOverwriteConflicts] = useState(false);
  const [offlinePeer, setOfflinePeer] = useState<LanDiscoveredPeer | null>(null);
  const [pendingUnpair, setPendingUnpair] = useState<{ pairId: string; name: string } | null>(null);
  const [unpairBusy, setUnpairBusy] = useState(false);
  const [legacyPinPeer, setLegacyPinPeer] = useState<LanDiscoveredPeer | null>(null);
  const [legacyPinDigits, setLegacyPinDigits] = useState("");
  const [legacyPinError, setLegacyPinError] = useState("");
  const [manualOpen, setManualOpen] = useState(false);
  const [manualField, setManualField] = useState<"addr" | "code">("addr");
  const [manualAddr, setManualAddr] = useState("");
  const [manualCode, setManualCode] = useState("");
  const [manualError, setManualError] = useState("");
  const [editNameOpen, setEditNameOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [nameBusy, setNameBusy] = useState(false);
  const [nameError, setNameError] = useState("");
  const [legacyNotice, setLegacyNotice] = useState("");

  const onImportedRef = useRef(onImported);
  const onMessageRef = useRef(onMessage);
  const onErrorRef = useRef(onError);
  onImportedRef.current = onImported;
  onMessageRef.current = onMessage;
  onErrorRef.current = onError;

  const tvRef = useRef(tv);
  tvRef.current = tv;
  const prefsRef = useRef(prefs.preferences);
  prefsRef.current = prefs.preferences;
  const playbackRef = useRef(playback);
  playbackRef.current = playback;
  const lastOpenedSessionIdRef = useRef("");
  const lastLegacyPushKeyRef = useRef("");

  useEffect(() => {
    tv.setLanUiActive(true);
    return () => {
      tv.setLanUiActive(false);
    };
  }, [tv.setLanUiActive]);

  const buildLegacySyncData = useCallback((): TvSyncData => {
    const favs: number[] = [];
    const postFavs: number[] = [];
    const history: { id: number; ep: number; t: number; dur: number; at: number }[] = [];
    for (const item of tvRef.current.library) {
      if (item.favorite) {
        if (item.content.kind === "video") favs.push(item.content.id);
        else postFavs.push(item.content.id);
      }
      if (item.progress && item.content.kind === "video") {
        history.push({
          id: item.content.id,
          ep: Math.max(1, Number(item.progress.part) || 1),
          t: item.progress.seconds,
          dur: item.progress.duration,
          at: item.progress.updatedAt,
        });
      }
    }
    return {
      favs,
      postFavs,
      history,
      contentPreferences: {
        blockedTags: prefsRef.current.blockedTags,
        pinnedTags: prefsRef.current.pinnedTags,
        paused: prefsRef.current.paused,
        hideUntagged: prefsRef.current.hideUntagged,
      },
      preferHevc: playbackRef.current.quality === "hevc",
      autoLine: autoLineEnabled(),
      lineBase: null,
    };
  }, []);

  const applyLegacySyncResult = useCallback(async (res: TvBidirectionalSyncResult): Promise<string> => {
    const summary = await applyTvSyncEnvelope({
      syncId: Date.now(),
      source: res.importedSourceFromTv ?? null,
      sync: res.tvSync,
      peerName: res.tvName,
    });
    await tvRef.current.reload();
    window.dispatchEvent(new Event("hg:line-changed"));
    window.dispatchEvent(new Event("hg:source-changed"));
    tvRef.current.refreshSourceState();
    const full = res.tvName ? `${res.tvName} · ${summary}` : summary;
    tvRef.current.notifySyncNotice(full);
    onMessageRef.current?.(full);
    if (res.importedSourceFromTv) onImportedRef.current?.();
    return full;
  }, []);

  const lan = useLanInterconnect({
    enabled: true,
    edition: "tv",
    deviceKind: "tv",
    defaultDeviceName: "HGhubX TV",
    getLocalSnapshot: tv.buildLanSyncSnapshot,
    applyIncomingSync: async (payload, meta) => {
      const summary = await tvRef.current.applyIncomingLanSync(payload, meta);
      onMessageRef.current?.(summary);
      return summary;
    },
    onSourcesChanged: ({ importedCount, fromName } = { importedCount: 0 }) => {
      window.dispatchEvent(new Event("hg:line-changed"));
      window.dispatchEvent(new Event("hg:source-changed"));
      tvRef.current.refreshSourceState();
      onImportedRef.current?.();
      if (importedCount > 0) {
        const summary = tr("lan.sourcesImported", importedCount);
        const full = fromName ? `${fromName} · ${summary}` : summary;
        tvRef.current.notifySyncNotice(full);
        onMessageRef.current?.(full);
      }
    },
    legacy: {
      buildLegacySyncData,
      applyLegacySyncResult,
      hasActiveSource: () => Boolean(tvRef.current.activeSource && !isDemoOfflineSource(tvRef.current.activeSource)),
    },
  });

  // Preserve compatibility with legacy browser HTML push (POST /push) and legacy v1 phone sync while this panel is open.
  useEffect(() => {
    let alive = true;
    let unlistenPush: UnlistenFn | null = null;

    const onLegacySyncApplied = (ev: Event) => {
      if (!alive) return;
      const detail = (ev as CustomEvent<{ env: TvSyncEnvelope; summary: string }>).detail;
      if (!detail) return;
      if (detail.env.source) {
        lastLegacyPushKeyRef.current = `${detail.env.source.id}@${detail.env.source.version}:${detail.env.source.installedAt}`;
      }
      const msg = detail.env.peerName ? `${detail.env.peerName} · ${detail.summary}` : detail.summary;
      setLegacyNotice(msg);
      onMessageRef.current?.(msg);
      onImportedRef.current?.();
    };
    window.addEventListener("hg:tv-sync-applied", onLegacySyncApplied);

    void listen<InstalledSourceSummary>("hg:source-pushed", (e) => {
      if (!alive || !e.payload) return;
      const s = e.payload;
      const key = `${s.id}@${s.version}:${s.installedAt}`;
      if (lastLegacyPushKeyRef.current === key) return;
      lastLegacyPushKeyRef.current = key;
      window.dispatchEvent(new Event("hg:line-changed"));
      window.dispatchEvent(new Event("hg:source-changed"));
      tvRef.current.refreshSourceState();
      const msg = tr("common.importedV", s.name, s.version);
      setLegacyNotice(msg);
      tvRef.current.notifySyncNotice(msg);
      onMessageRef.current?.(msg);
      onImportedRef.current?.();
    })
      .then((fn) => {
        if (alive) unlistenPush = fn;
        else fn();
      })
      .catch(() => {});

    return () => {
      alive = false;
      window.removeEventListener("hg:tv-sync-applied", onLegacySyncApplied);
      unlistenPush?.();
    };
  }, []);

  // Sync background setting changes back into TvProvider so background snapshot updates stay aligned.
  useEffect(() => {
    if (lan.config) {
      tv.setLanBackgroundEnabled(lan.config.allowBackground);
    }
  }, [lan.config?.allowBackground, tv.setLanBackgroundEnabled]);

  // Reset remember checkbox whenever a fresh incoming request arrives.
  useEffect(() => {
    if (lan.incomingRequest) {
      setRememberIncoming(lan.incomingRequest.wantRemember !== false);
    }
  }, [lan.incomingRequest?.reqId]);

  // Auto-open the Connected Peer Action Modal whenever a new session establishes.
  useEffect(() => {
    const sid = lan.activeSession?.sessionId ?? "";
    if (!sid) {
      lastOpenedSessionIdRef.current = "";
      setSessionModalOpen(false);
      setSessionSubView("actions");
      setSessionStatus("");
      setSessionError("");
      return;
    }
    if (lastOpenedSessionIdRef.current !== sid) {
      lastOpenedSessionIdRef.current = sid;
      setSessionModalOpen(true);
      setSessionSubView("actions");
      setSessionStatus("");
      setSessionError("");
      setOverwriteConflicts(false);
    }
  }, [lan.activeSession?.sessionId]);

  // Remote digit entry for Manual Connect modal.
  useRemoteScope({
    id: "tv-lan-manual",
    priority: 120,
    onKey: (key) => {
      if (!manualOpen) return false;
      if (isDigitKey(key)) {
        setManualError("");
        if (manualField === "addr") {
          setManualAddr((prev) => (prev.length < 32 ? prev + key : prev));
        } else {
          setManualCode((prev) => (prev.length < 4 ? prev + key : prev));
        }
        return true;
      }
      return false;
    },
  });

  // Remote digit entry for Legacy v1 PIN modal.
  useRemoteScope({
    id: "tv-lan-legacy-code",
    priority: 120,
    onKey: (key) => {
      if (!legacyPinPeer) return false;
      if (isDigitKey(key)) {
        setLegacyPinError("");
        setLegacyPinDigits((prev) => (prev.length < 4 ? prev + key : prev));
        return true;
      }
      return false;
    },
  });

  // Remote digit entry for Edit Device Name modal.
  useRemoteScope({
    id: "tv-lan-edit-name",
    priority: 120,
    onKey: (key) => {
      if (!editNameOpen) return false;
      if (isDigitKey(key)) {
        setNameError("");
        setNameDraft((prev) => (prev.length < 32 ? prev + key : prev));
        return true;
      }
      return false;
    },
  });

  const deviceName = lan.sessionInfo?.deviceName || lan.config?.deviceName || "HGhubX TV";
  const allowBackground = lan.config?.allowBackground ?? tv.lanBackgroundEnabled;
  const qrUrl = lan.sessionInfo?.qrUrl || "";
  const pairCode = lan.sessionInfo?.pairCode || "";
  const localAddress = lan.sessionInfo?.ip
    ? `${lan.sessionInfo.ip}${lan.sessionInfo.port ? `:${lan.sessionInfo.port}` : ""}`
    : "";

  const { pairedOnline, nearbyOnline, pairedOffline } = useMemo(() => {
    const po: LanDiscoveredPeer[] = [];
    const no: LanDiscoveredPeer[] = [];
    const pf: LanDiscoveredPeer[] = [];
    for (const peer of lan.peers) {
      if (peer.paired && peer.online) po.push(peer);
      else if (!peer.paired && peer.online) no.push(peer);
      else if (peer.paired && !peer.online) pf.push(peer);
    }
    return { pairedOnline: po, nearbyOnline: no, pairedOffline: pf };
  }, [lan.peers]);

  const installedNonDemoSources = useMemo(() => {
    if (!tv.sourceState || tv.sourceState === "unsupported") return [];
    return tv.sourceState.sources.filter((s) => !isDemoOfflineSource(s));
  }, [tv.sourceState]);

  const localSendableIds = useMemo(() => {
    if (lan.catalog?.localSources?.length) {
      return lan.catalog.localSources.filter((s) => !s.isDemo).map((s) => s.id);
    }
    return installedNonDemoSources.map((s) => s.id);
  }, [lan.catalog?.localSources, installedNonDemoSources]);

  const activeSendableSourceId = useMemo(() => {
    if (tv.activeSource && !isDemoOfflineSource(tv.activeSource)) return tv.activeSource.id;
    const catActive = lan.catalog?.localSources?.find((s) => s.active && !s.isDemo);
    return catActive?.id ?? null;
  }, [tv.activeSource, lan.catalog?.localSources]);

  const peerSources: LanCatalogItem[] = useMemo(
    () => (lan.catalog?.peerSources ?? []).filter((s) => !s.isDemo),
    [lan.catalog?.peerSources],
  );

  const recommendedPullIds = useMemo(
    () =>
      peerSources
        .filter((s) =>
          s.statusWithPeer === "new" ||
          s.statusWithPeer === "upgrade" ||
          (overwriteConflicts && s.statusWithPeer === "conflict"),
        )
        .map((s) => s.id),
    [peerSources, overwriteConflicts],
  );

  const hasConflictPeerSource = useMemo(
    () => peerSources.some((s) => s.statusWithPeer === "conflict"),
    [peerSources],
  );

  const isPeerConnected = (peer: LanDiscoveredPeer): boolean => {
    const active = lan.activeSession?.peer;
    if (!active) return false;
    if (active.deviceId && peer.deviceId && active.deviceId === peer.deviceId) return true;
    return active.ip === peer.ip && active.port === peer.port;
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    lan.clearError();
    try {
      await lan.refresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleToggleBackground = async () => {
    if (bgBusy) return;
    setBgBusy(true);
    try {
      const next = await lan.updateConfig({ allowBackground: !allowBackground });
      tv.setLanBackgroundEnabled(next.allowBackground);
    } catch (e) {
      onErrorRef.current?.(formatLanError(e));
    } finally {
      setBgBusy(false);
    }
  };

  const handleConnectPeer = async (peer: LanDiscoveredPeer) => {
    if (lan.busy) return;
    if (isPeerConnected(peer)) {
      setSessionModalOpen(true);
      setSessionSubView("actions");
      void lan.loadCatalog().catch(() => {});
      return;
    }
    if (peer.paired && !peer.online) {
      setOfflinePeer(peer);
      return;
    }
    if (peer.protocolVersion === 1 && !peer.paired) {
      setLegacyPinPeer(peer);
      setLegacyPinDigits("");
      setLegacyPinError("");
      return;
    }
    try {
      const res = await lan.connectPeer(peer, { wantRemember: true });
      if (res.status === "rejected") {
        const msg = tr("lan.connectRejected");
        onErrorRef.current?.(msg);
        setLegacyNotice(msg);
      } else if (res.status === "timeout") {
        const msg = tr("lan.connectTimeout");
        onErrorRef.current?.(msg);
        setLegacyNotice(msg);
      } else if (res.status === "connected" && res.sessionId) {
        setSessionModalOpen(true);
        setSessionSubView("actions");
      }
    } catch (e) {
      onErrorRef.current?.(formatLanError(e));
    }
  };

  const handleLegacyCodeSubmit = async () => {
    if (!legacyPinPeer || legacyPinDigits.length !== 4 || lan.busy) return;
    const target = legacyPinPeer;
    const code = legacyPinDigits;
    setLegacyPinError("");
    try {
      await lan.connectPeer(target, { code, wantRemember: true });
      setLegacyPinPeer(null);
      setLegacyPinDigits("");
    } catch (e) {
      setLegacyPinError(formatLanError(e));
    }
  };

  const openManualModal = () => {
    setManualAddr((prev) => prev || subnetPrefixOf(lan.sessionInfo?.ip));
    setManualCode("");
    setManualField("addr");
    setManualError("");
    setManualOpen(true);
  };

  const handleManualKey = (token: (typeof MANUAL_KEYS)[number]) => {
    setManualError("");
    if (token === "clear") {
      if (manualField === "addr") setManualAddr("");
      else setManualCode("");
      return;
    }
    if (token === "del") {
      if (manualField === "addr") setManualAddr((p) => p.slice(0, -1));
      else setManualCode((p) => p.slice(0, -1));
      return;
    }
    if (manualField === "addr") {
      if (token === ":17656") {
        setManualAddr((prev) => {
          const hostOnly = prev.replace(/:\d*$/, "");
          return `${hostOnly}:17656`;
        });
      } else {
        setManualAddr((prev) => (prev.length < 32 ? prev + token : prev));
      }
      return;
    }
    if (/^\d$/.test(token)) {
      setManualCode((prev) => (prev.length < 4 ? prev + token : prev));
    }
  };

  const handleManualConnect = async () => {
    const raw = manualAddr.trim();
    if (!raw || lan.busy) return;
    setManualError("");
    try {
      const res = await lan.connectManualOrQr(raw, {
        code: manualCode.trim() || undefined,
        wantRemember: true,
      });
      if (res.status === "rejected") {
        setManualError(tr("lan.connectRejected"));
        return;
      }
      if (res.status === "timeout") {
        setManualError(tr("lan.connectTimeout"));
        return;
      }
      if (res.status === "connected") {
        setManualOpen(false);
        if (res.sessionId) {
          setSessionModalOpen(true);
          setSessionSubView("actions");
        }
      }
    } catch (e) {
      setManualError(formatLanError(e));
    }
  };

  const handleSendSources = async (ids: string[]) => {
    if (!ids.length || lan.busy) return;
    setSessionError("");
    setSessionStatus("");
    try {
      const report = await lan.pushSources(ids, { activateFirstIfNone: true });
      const sentCount = report.imported.length;
      if (report.failed.length > 0 && sentCount === 0) {
        setSessionError(formatLanError(report.failed[0].error));
        return;
      }
      const msg = tr("lan.sourcesSent", sentCount > 0 ? sentCount : ids.length);
      setSessionStatus(msg);
      onMessageRef.current?.(msg);
    } catch (e) {
      setSessionError(formatLanError(e));
    }
  };

  const handlePullSources = async (ids: string[], allowOverwrite = overwriteConflicts) => {
    if (!ids.length || lan.busy) return;
    setSessionError("");
    setSessionStatus("");
    try {
      const report = await lan.pullSources(ids, { overwriteConflicts: allowOverwrite });
      if (report.failed.length > 0 && report.imported.length === 0) {
        setSessionError(formatLanError(report.failed[0].error));
        return;
      }
      const msg = tr("lan.sourcesImported", report.imported.length);
      setSessionStatus(msg);
      onMessageRef.current?.(msg);
    } catch (e) {
      setSessionError(formatLanError(e));
    }
  };

  const handleSyncData = async () => {
    if (lan.busy) return;
    setSessionError("");
    setSessionStatus("");
    try {
      await lan.syncSelected({
        libraries: true,
        contentPrefs: true,
        sourceOrg: false,
        playbackPrefs: true,
      });
      const msg = tr("lan.syncComplete");
      setSessionStatus(msg);
      onMessageRef.current?.(msg);
    } catch (e) {
      setSessionError(formatLanError(e));
    }
  };

  const handleConfirmUnpair = async () => {
    if (!pendingUnpair || unpairBusy) return;
    setUnpairBusy(true);
    try {
      await lan.unpairPeer(pendingUnpair.pairId);
      setPendingUnpair(null);
      setOfflinePeer(null);
      const msg = tr("tv.unpaired");
      setSessionStatus(msg);
      onMessageRef.current?.(msg);
    } catch (e) {
      const err = formatLanError(e);
      setSessionError(err);
      onErrorRef.current?.(err);
      setPendingUnpair(null);
    } finally {
      setUnpairBusy(false);
    }
  };

  const openEditNameModal = () => {
    setNameDraft(deviceName);
    setNameError("");
    setEditNameOpen(true);
  };

  const handleNameKey = (token: (typeof NAME_KEYS)[number]) => {
    setNameError("");
    if (token === "clear") {
      setNameDraft("");
      return;
    }
    if (token === "del") {
      setNameDraft((p) => p.slice(0, -1));
      return;
    }
    setNameDraft((p) => (p.length < 32 ? p + token : p));
  };

  const handleSaveName = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || nameBusy) return;
    setNameBusy(true);
    setNameError("");
    try {
      await lan.updateConfig({ deviceName: trimmed });
      setEditNameOpen(false);
      onMessageRef.current?.(tr("common.saved"));
    } catch (e) {
      setNameError(formatLanError(e));
    } finally {
      setNameBusy(false);
    }
  };

  const renderPeerButton = (peer: LanDiscoveredPeer) => {
    const key = peerStableKey(peer);
    const connected = isPeerConnected(peer);
    const syncTime = peer.paired ? formatSyncTime(peer.lastSyncedAt) : "";
    const meta = [peer.ip, syncTime].filter(Boolean).join(" · ");
    return (
      <button
        key={key}
        type="button"
        className={`tv-lan-peer-btn${connected ? " is-connected" : ""}${peer.online ? " is-online" : ""}`}
        data-tv-focus={`lan-peer-${key}`}
        disabled={lan.busy}
        onClick={() => void handleConnectPeer(peer)}
      >
        <span className="tv-lan-peer-main">
          <span className={`tv-lan-kind-badge is-${peer.kind}`}>
            {deviceKindLabel(peer.kind)}
          </span>
          <span className="tv-lan-peer-copy">
            <strong>
              {peer.name}
              {peer.protocolVersion === 1 && (
                <span className="tv-lan-mini-tag">{tr("lan.legacyTv")}</span>
              )}
            </strong>
            {meta && <small>{meta}</small>}
          </span>
        </span>
        <span className="tv-lan-peer-state">
          {connected ? (
            <span className="tv-lan-pill is-connected">{tr("lan.statusConnected")}</span>
          ) : peer.online ? (
            <span className="tv-lan-pill is-online">
              <i className="tv-lan-dot" aria-hidden="true" />
              {peer.paired ? tr("lan.statusPaired") : tr("lan.statusOnline")}
            </span>
          ) : (
            <span className="tv-lan-pill is-offline">{tr("lan.statusPaired")}</span>
          )}
        </span>
      </button>
    );
  };

  const activePairId = lan.activeSession?.pairId ?? lan.activeSession?.peer.pairId ?? null;
  const statusBanner = lan.notice || legacyNotice;

  return (
    <div className={`tv-lan-root${compact ? " is-compact" : ""}`}>
      <div className={`tv-lan-grid${compact ? " is-compact" : ""}`}>
        {/* Left column: identity header, background toggle & D-pad peer list */}
        <div className="tv-lan-left">
          <div className="tv-lan-identity">
            <div className="tv-lan-identity-info">
              <span className="tv-lan-kind-badge is-tv">{tr("lan.deviceTv")}</span>
              <div className="tv-lan-identity-copy">
                <div className="tv-lan-identity-name">
                  <strong>{deviceName}</strong>
                  <span className="tv-lan-self-tag">{tr("lan.thisDevice")}</span>
                </div>
                {localAddress && (
                  <div className="tv-lan-identity-ip">
                    <span className="tv-lan-dot" aria-hidden="true" />
                    <span>{localAddress}</span>
                  </div>
                )}
              </div>
            </div>
            <div className="tv-lan-identity-actions" data-tv-region="lan-identity-actions">
              <button
                type="button"
                data-tv-focus="lan-edit-name"
                disabled={lan.busy}
                onClick={openEditNameModal}
              >
                {tr("lan.editName")}
              </button>
              <button
                type="button"
                data-tv-focus="lan-refresh"
                disabled={refreshing || lan.busy}
                onClick={() => void handleRefresh()}
              >
                {tr("lan.refresh")}
              </button>
            </div>
          </div>

          {!compact && (
            <div className="tv-lan-bg-card" data-tv-region="lan-bg-toggle">
              <div className="tv-lan-bg-copy">
                <strong id="tv-lan-bg-label">{tr("lan.backgroundSyncTitle")}</strong>
                <p>{tr("lan.backgroundSyncHint")}</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-labelledby="tv-lan-bg-label"
                aria-checked={allowBackground}
                data-tv-focus="lan-bg-sync"
                disabled={bgBusy}
                onClick={() => void handleToggleBackground()}
              >
                {allowBackground ? tr("common.enabled") : tr("common.disabled")}
              </button>
            </div>
          )}

          {lan.sessionInfo?.localNetworkError && (
            <p role="alert" className="tv-lan-alert">
              {tr("lan.localNetworkRestricted")}
            </p>
          )}
          {lan.error && (
            <div role="alert" className="tv-lan-alert">
              <p>{formatLanError(lan.error)}</p>
              <small>{tr("lan.apIsolationHint")}</small>
            </div>
          )}
          {statusBanner && (
            <p role="status" className="tv-lan-status-banner">{statusBanner}</p>
          )}

          <div className="tv-lan-peers-box" data-tv-region="lan-peers" data-tv-columns="1">
            {lan.peers.length === 0 ? (
              <div className="tv-lan-empty">
                <p>{tr("lan.emptyHint")}</p>
              </div>
            ) : (
              <>
                {pairedOnline.length > 0 && (
                  <>
                    <div className="tv-lan-group-head">
                      {tr("lan.statusPaired")} · {tr("lan.statusOnline")}
                    </div>
                    {pairedOnline.map(renderPeerButton)}
                  </>
                )}
                {nearbyOnline.length > 0 && (
                  <>
                    <div className="tv-lan-group-head">{tr("lan.sectionNearby")}</div>
                    {nearbyOnline.map(renderPeerButton)}
                  </>
                )}
                {pairedOffline.length > 0 && (
                  <>
                    <div className="tv-lan-group-head">{tr("lan.sectionPairedOffline")}</div>
                    {pairedOffline.map(renderPeerButton)}
                  </>
                )}
              </>
            )}
          </div>
        </div>

        {/* Right column: always-visible local QR, 4-digit pairCode & manual fallback */}
        <div className="tv-lan-right" data-tv-region="lan-qr" data-tv-columns="1">
          <div className="tv-lan-qr-card">
            <div className="tv-lan-qr-head">{tr("lan.myQrCode")}</div>
            {qrUrl ? (
              <div className="tv-lan-qr-wrap">
                <QrCode
                  value={qrUrl}
                  size={compact ? 188 : 204}
                  quietZone={2}
                  ariaLabel={tr("lan.myQrCode")}
                />
              </div>
            ) : (
              <div className="tv-lan-qr-placeholder" role="status">
                {tr("common.loadingPending")}
              </div>
            )}
            {pairCode && (
              <div className="tv-lan-code-row">
                <span className="tv-lan-code-label">{tr("lan.pairCode")}</span>
                <span className="tv-lan-code-digits">{formatCodeDigits(pairCode)}</span>
              </div>
            )}
            {localAddress && (
              <div className="tv-lan-addr-line">http://{localAddress}</div>
            )}
            <p className="tv-lan-browser-hint">{tr("lan.browserPushHint")}</p>
            <button
              type="button"
              className="tv-lan-manual-btn"
              data-tv-focus="lan-manual-connect"
              disabled={lan.busy}
              onClick={openManualModal}
            >
              {tr("lan.manualConnect")}
            </button>
          </div>
        </div>
      </div>

      {/* Zero-typing Incoming SAS Confirmation Modal */}
      {lan.incomingRequest && (
        <TvModal
          id="tv-lan-incoming"
          title={tr("lan.incomingRequestTitle", lan.incomingRequest.fromName)}
          hideClose
          compact
          onClose={() => void lan.respondIncoming(false, false)}
        >
          <div className="tv-lan-sas-meta">
            <span className={`tv-lan-kind-badge is-${lan.incomingRequest.fromKind}`}>
              {deviceKindLabel(lan.incomingRequest.fromKind)}
            </span>
            <span>{lan.incomingRequest.ip}</span>
          </div>
          <div className="tv-lan-sas-box">
            <span className="tv-lan-sas-label">{tr("lan.verifyCode")}</span>
            <strong className="tv-lan-sas-digits">{formatCodeDigits(lan.incomingRequest.sas)}</strong>
            <p className="tv-lan-sas-hint">{tr("lan.verifyCodeHint")}</p>
          </div>
          <div className="tv-lan-modal-stack" data-tv-region="lan-incoming-remember" data-tv-columns="1">
            <button
              type="button"
              role="checkbox"
              aria-checked={rememberIncoming}
              data-tv-focus="lan-inc-remember"
              onClick={() => setRememberIncoming((v) => !v)}
            >
              {tr("lan.rememberDevice")}
            </button>
          </div>
          <div className="tv-options tv-lan-modal-actions" data-tv-region="lan-incoming-actions">
            <button
              type="button"
              className="tv-primary"
              data-tv-initial=""
              data-tv-focus="lan-inc-allow"
              onClick={() => void lan.respondIncoming(true, rememberIncoming)}
            >
              {tr("lan.allow")}
            </button>
            <button
              type="button"
              data-tv-focus="lan-inc-reject"
              onClick={() => void lan.respondIncoming(false, false)}
            >
              {tr("lan.reject")}
            </button>
          </div>
        </TvModal>
      )}

      {/* Outgoing SAS Waiting Modal */}
      {lan.outgoingSas && (
        <TvModal
          id="tv-lan-outgoing"
          title={tr("lan.waitingConfirmation")}
          hideClose
          compact
          onClose={() => void lan.cancelConnect()}
        >
          <p className="tv-lan-muted">{lan.outgoingSas.peerName}</p>
          <div className="tv-lan-sas-box">
            <span className="tv-lan-sas-label">{tr("lan.verifyCode")}</span>
            <strong className="tv-lan-sas-digits">{formatCodeDigits(lan.outgoingSas.sas)}</strong>
            <p className="tv-lan-sas-hint">{tr("lan.verifyCodeHint")}</p>
          </div>
          <div className="tv-options tv-lan-modal-actions" data-tv-region="lan-outgoing-actions">
            <button
              type="button"
              data-tv-initial=""
              data-tv-focus="lan-out-cancel"
              onClick={() => void lan.cancelConnect()}
            >
              {tr("lan.cancel")}
            </button>
          </div>
        </TvModal>
      )}

      {/* Connected Peer Action Modal (1-press remote actions + Pull Sources subview) */}
      {lan.activeSession && sessionModalOpen && !pendingUnpair && (
        <TvModal
          id="tv-lan-session"
          title={
            sessionSubView === "pull"
              ? tr("lan.pullSources")
              : tr("lan.connectedTo", lan.activeSession.peer.name)
          }
          compact={sessionSubView === "actions"}
          onClose={() => {
            if (sessionSubView === "pull") {
              setSessionSubView("actions");
              return;
            }
            setSessionModalOpen(false);
          }}
        >
          <div className="tv-lan-sas-meta">
            <span className={`tv-lan-kind-badge is-${lan.activeSession.peer.kind}`}>
              {deviceKindLabel(lan.activeSession.peer.kind)}
            </span>
            <span>{lan.activeSession.peer.ip}</span>
          </div>

          {sessionError && <p role="alert" className="tv-lan-alert">{sessionError}</p>}
          {sessionStatus && <p role="status" className="tv-lan-status-banner">{sessionStatus}</p>}

          {sessionSubView === "actions" ? (
            <div className="tv-lan-action-list" data-tv-region="lan-session-actions" data-tv-columns="1">
              <button
                type="button"
                className={activeSendableSourceId ? "tv-primary" : undefined}
                data-tv-initial={activeSendableSourceId ? "" : undefined}
                data-tv-focus="lan-act-send-active"
                disabled={lan.busy || !activeSendableSourceId}
                onClick={() => activeSendableSourceId && void handleSendSources([activeSendableSourceId])}
              >
                {tr("lan.sendActiveSource")}
              </button>
              <button
                type="button"
                data-tv-focus="lan-act-send-all"
                disabled={lan.busy || localSendableIds.length === 0}
                onClick={() => void handleSendSources(localSendableIds)}
              >
                {tr("lan.sendAllSources", localSendableIds.length)}
              </button>
              <button
                type="button"
                className={!activeSendableSourceId ? "tv-primary" : undefined}
                data-tv-initial={!activeSendableSourceId ? "" : undefined}
                data-tv-focus="lan-act-pull"
                disabled={lan.busy}
                onClick={() => {
                  setSessionError("");
                  setSessionStatus("");
                  setSessionSubView("pull");
                  void lan.loadCatalog().catch(() => {});
                }}
              >
                {tr("lan.pullSources")}
              </button>
              <button
                type="button"
                data-tv-focus="lan-act-sync"
                disabled={lan.busy}
                onClick={() => void handleSyncData()}
              >
                {lan.busy ? tr("lan.syncing") : tr("lan.syncData")}
              </button>
              {activePairId && (
                <button
                  type="button"
                  className="tv-danger-btn"
                  data-tv-focus="lan-act-unpair"
                  disabled={lan.busy}
                  onClick={() => setPendingUnpair({
                    pairId: activePairId,
                    name: lan.activeSession!.peer.name,
                  })}
                >
                  {tr("lan.unpair")}
                </button>
              )}
              <button
                type="button"
                data-tv-focus="lan-act-disconnect"
                disabled={lan.busy}
                onClick={() => {
                  setSessionModalOpen(false);
                  void lan.disconnect();
                }}
              >
                {tr("lan.disconnect")}
              </button>
            </div>
          ) : (
            <div className="tv-lan-pull-view">
              {peerSources.length === 0 ? (
                <p className="tv-lan-muted">{tr("lan.noSourcesAvailable")}</p>
              ) : (
                <>
                  <div className="tv-options tv-lan-pull-top" data-tv-region="lan-pull-top">
                    {recommendedPullIds.length > 0 && (
                      <button
                        type="button"
                        className="tv-primary"
                        data-tv-initial=""
                        data-tv-focus="lan-pull-recommended"
                        disabled={lan.busy}
                        onClick={() => void handlePullSources(recommendedPullIds, overwriteConflicts)}
                      >
                        {tr("lan.pullSelectedSources", recommendedPullIds.length)}
                      </button>
                    )}
                    {hasConflictPeerSource && (
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={overwriteConflicts}
                        data-tv-focus="lan-pull-overwrite"
                        disabled={lan.busy}
                        onClick={() => setOverwriteConflicts((v) => !v)}
                      >
                        {tr("lan.overwriteConflicts")}
                      </button>
                    )}
                  </div>
                  <div className="tv-lan-peer-list" data-tv-region="lan-pull-list" data-tv-columns="1">
                    {peerSources.map((src, idx) => (
                      <button
                        key={src.id}
                        type="button"
                        className="tv-lan-peer-btn"
                        data-tv-focus={`lan-pull-src-${src.id}`}
                        data-tv-initial={recommendedPullIds.length === 0 && idx === 0 ? "" : undefined}
                        disabled={lan.busy}
                        onClick={() =>
                          void handlePullSources(
                            [src.id],
                            src.statusWithPeer === "conflict" ? true : overwriteConflicts,
                          )
                        }
                      >
                        <span className="tv-lan-peer-copy">
                          <strong>{src.name}</strong>
                          <small>v{src.version}</small>
                        </span>
                        <span className={`tv-lan-pill is-cat-${src.statusWithPeer}`}>
                          {catalogStatusLabel(src.statusWithPeer)}
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
              <div className="tv-options tv-lan-modal-actions" data-tv-region="lan-pull-back">
                <button
                  type="button"
                  data-tv-focus="lan-pull-return"
                  data-tv-initial={peerSources.length === 0 ? "" : undefined}
                  onClick={() => setSessionSubView("actions")}
                >
                  {tr("common.back")}
                </button>
              </div>
            </div>
          )}
        </TvModal>
      )}

      {/* Offline Paired Peer Modal */}
      {offlinePeer && !pendingUnpair && (
        <TvModal
          id="tv-lan-offline-peer"
          title={offlinePeer.name}
          compact
          onClose={() => setOfflinePeer(null)}
        >
          <div className="tv-lan-sas-meta">
            <span className={`tv-lan-kind-badge is-${offlinePeer.kind}`}>
              {deviceKindLabel(offlinePeer.kind)}
            </span>
            <span>{[offlinePeer.ip, formatSyncTime(offlinePeer.lastSyncedAt)].filter(Boolean).join(" · ")}</span>
          </div>
          <div className="tv-lan-action-list" data-tv-region="lan-offline-actions" data-tv-columns="1">
            {offlinePeer.ip && (
              <button
                type="button"
                className="tv-primary"
                data-tv-initial=""
                data-tv-focus="lan-offline-connect"
                disabled={lan.busy}
                onClick={() => {
                  const target = offlinePeer;
                  setOfflinePeer(null);
                  void lan.connectPeer({ ...target, online: true }, { wantRemember: true }).then((res) => {
                    if (res.status === "connected" && res.sessionId) {
                      setSessionModalOpen(true);
                      setSessionSubView("actions");
                    }
                  }).catch((e) => onErrorRef.current?.(formatLanError(e)));
                }}
              >
                {tr("lan.connect")}
              </button>
            )}
            {offlinePeer.pairId && (
              <button
                type="button"
                className="tv-danger-btn"
                data-tv-initial={!offlinePeer.ip ? "" : undefined}
                data-tv-focus="lan-offline-unpair"
                onClick={() => setPendingUnpair({
                  pairId: offlinePeer.pairId!,
                  name: offlinePeer.name,
                })}
              >
                {tr("lan.unpair")}
              </button>
            )}
            <button
              type="button"
              data-tv-focus="lan-offline-cancel"
              onClick={() => setOfflinePeer(null)}
            >
              {tr("lan.cancel")}
            </button>
          </div>
        </TvModal>
      )}

      {/* Confirm Unpair Modal */}
      {pendingUnpair && (
        <TvModal
          id="tv-lan-unpair-confirm"
          title={tr("lan.unpair")}
          hideClose
          compact
          onClose={() => { if (!unpairBusy) setPendingUnpair(null); }}
        >
          <p>{tr("lan.unpairConfirm", pendingUnpair.name)}</p>
          <div className="tv-options tv-lan-modal-actions" data-tv-region="lan-unpair-confirm">
            <button
              type="button"
              data-tv-initial=""
              data-tv-focus="lan-unpair-cancel"
              disabled={unpairBusy}
              onClick={() => setPendingUnpair(null)}
            >
              {tr("lan.cancel")}
            </button>
            <button
              type="button"
              className="tv-danger-btn"
              data-tv-focus="lan-unpair-ok"
              disabled={unpairBusy}
              onClick={() => void handleConfirmUnpair()}
            >
              {tr("lan.unpair")}
            </button>
          </div>
        </TvModal>
      )}

      {/* Legacy v1 TV 4-Digit Code Modal */}
      {legacyPinPeer && (
        <TvModal
          id="tv-lan-legacy-code"
          title={legacyPinPeer.name}
          compact
          onClose={() => { if (!lan.busy) setLegacyPinPeer(null); }}
        >
          <p className="tv-lan-muted">{tr("lan.legacyCodePrompt")}</p>
          <div className="tv-pin-dots" role="status" aria-live="polite">
            {[0, 1, 2, 3].map((idx) => (
              <span
                key={idx}
                className={`tv-pin-dot${idx < legacyPinDigits.length ? " is-filled" : ""}${idx === legacyPinDigits.length ? " is-current" : ""}`}
              >
                {legacyPinDigits[idx] ?? ""}
              </span>
            ))}
          </div>
          {legacyPinError && <p role="alert" className="tv-lan-alert">{legacyPinError}</p>}
          <div className="tv-pin-keypad tv-lan-keypad-center" data-tv-region="lan-legacy-keypad" data-tv-columns="3">
            {LEGACY_CODE_KEYS.map((item) => (
              <button
                key={item}
                type="button"
                data-tv-focus={`lan-legacy-key-${item}`}
                data-tv-initial={item === "1" ? "" : undefined}
                disabled={lan.busy}
                onClick={() => {
                  setLegacyPinError("");
                  if (item === "clear") setLegacyPinDigits("");
                  else if (item === "del") setLegacyPinDigits((p) => p.slice(0, -1));
                  else setLegacyPinDigits((p) => (p.length < 4 ? p + item : p));
                }}
              >
                {item === "clear" ? tr("common.clearShort") : item === "del" ? tr("common.delete") : item}
              </button>
            ))}
          </div>
          <div className="tv-options tv-lan-modal-actions" data-tv-region="lan-legacy-actions">
            <button
              type="button"
              data-tv-focus="lan-legacy-cancel"
              disabled={lan.busy}
              onClick={() => setLegacyPinPeer(null)}
            >
              {tr("lan.cancel")}
            </button>
            <button
              type="button"
              className="tv-primary"
              data-tv-focus="lan-legacy-submit"
              disabled={lan.busy || legacyPinDigits.length !== 4}
              onClick={() => void handleLegacyCodeSubmit()}
            >
              {tr("lan.connect")}
            </button>
          </div>
        </TvModal>
      )}

      {/* Manual Connect Modal (D-pad native IP:Port + 4-digit code keypad) */}
      {manualOpen && (
        <TvModal
          id="tv-lan-manual"
          title={tr("lan.manualConnect")}
          onClose={() => { if (!lan.busy) setManualOpen(false); }}
          footer={
            <div className="tv-options" data-tv-region="lan-manual-footer">
              <button
                type="button"
                data-tv-focus="lan-manual-cancel"
                disabled={lan.busy}
                onClick={() => setManualOpen(false)}
              >
                {tr("lan.cancel")}
              </button>
              <button
                type="button"
                className="tv-primary"
                data-tv-focus="lan-manual-submit"
                disabled={lan.busy || !manualAddr.trim()}
                onClick={() => void handleManualConnect()}
              >
                {lan.busy ? tr("common.loadingPending") : tr("lan.connect")}
              </button>
            </div>
          }
        >
          <div className="tv-lan-manual-fields" data-tv-region="lan-manual-fields" data-tv-columns="2">
            <button
              type="button"
              className={`tv-lan-field-btn${manualField === "addr" ? " is-selected" : ""}`}
              data-tv-focus="lan-manual-addr-field"
              aria-pressed={manualField === "addr"}
              onClick={() => setManualField("addr")}
            >
              <small>{tr("lan.addressPlaceholder")}</small>
              <strong>{manualAddr || "—"}</strong>
            </button>
            <button
              type="button"
              className={`tv-lan-field-btn${manualField === "code" ? " is-selected" : ""}`}
              data-tv-focus="lan-manual-code-field"
              aria-pressed={manualField === "code"}
              onClick={() => setManualField("code")}
            >
              <small>{tr("lan.pairCodePlaceholder")}</small>
              <strong>{manualCode ? formatCodeDigits(manualCode) : "—"}</strong>
            </button>
          </div>
          {manualError && <p role="alert" className="tv-lan-alert">{manualError}</p>}
          <div className="tv-lan-manual-keypad" data-tv-region="lan-manual-keypad" data-tv-columns="4">
            {MANUAL_KEYS.map((token) => (
              <button
                key={token}
                type="button"
                data-tv-focus={`lan-manual-key-${token}`}
                data-tv-initial={token === "1" ? "" : undefined}
                disabled={lan.busy || (manualField === "code" && (token === "." || token === ":" || token === ":17656"))}
                onClick={() => handleManualKey(token)}
              >
                {token === "del"
                  ? tr("common.delete")
                  : token === "clear"
                    ? tr("common.clearShort")
                    : token}
              </button>
            ))}
          </div>
        </TvModal>
      )}

      {/* Edit Device Name Modal (D-pad native keypad) */}
      {editNameOpen && (
        <TvModal
          id="tv-lan-edit-name"
          title={tr("lan.deviceName")}
          onClose={() => { if (!nameBusy) setEditNameOpen(false); }}
          footer={
            <div className="tv-options" data-tv-region="lan-name-footer">
              <button
                type="button"
                data-tv-focus="lan-name-cancel"
                disabled={nameBusy}
                onClick={() => setEditNameOpen(false)}
              >
                {tr("lan.cancel")}
              </button>
              <button
                type="button"
                className="tv-primary"
                data-tv-initial={nameDraft.trim() ? "" : undefined}
                data-tv-focus="lan-name-save"
                disabled={nameBusy || !nameDraft.trim()}
                onClick={() => void handleSaveName()}
              >
                {tr("lan.save")}
              </button>
            </div>
          }
        >
          <div className="tv-lan-name-preview" role="status">
            {nameDraft || "—"}
          </div>
          {nameError && <p role="alert" className="tv-lan-alert">{nameError}</p>}
          <div className="tv-lan-name-keypad" data-tv-region="lan-name-keypad" data-tv-columns="9">
            {NAME_KEYS.map((token) => (
              <button
                key={token === " " ? "space" : token}
                type="button"
                data-tv-focus={`lan-name-key-${token === " " ? "space" : token}`}
                disabled={nameBusy}
                onClick={() => handleNameKey(token)}
              >
                {token === "del"
                  ? tr("common.delete")
                  : token === "clear"
                    ? tr("common.clearShort")
                    : token === " "
                      ? "␣"
                      : token}
              </button>
            ))}
          </div>
        </TvModal>
      )}
    </div>
  );
}
