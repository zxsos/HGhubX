import { useCallback, useEffect, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api, fmtTime, isMobile } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import { N_, tr, trDynamic } from "../../shared/i18n";
import {
  LAN_EVENTS,
  type LanDeviceKind,
  type LanDiscoveredPeer,
  type LanHandoffEvent,
  type LanHandoffPayload,
  type LanPairedPeerSummary,
} from "../../shared/lan/types";
import { mergeAndSortLanPeers } from "../../shared/lan/useLanInterconnect";
import { useStore } from "../../shared/model/store";
import { IClose, IPlayF, IRefresh } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";
import "../../styles/lan-interconnect.css";

/** Compact screen-cast / play-handoff icon reused by Feed, Posts, and the handoff banner. */
export function LanHandoffIcon({ size = 16, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <path d="M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6" />
      <path d="M2 12a9 9 0 0 1 8 8" />
      <path d="M2 16a5 5 0 0 1 4 4" />
      <circle cx="2.5" cy="19.5" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function LanDeviceKindIcon({ kind, size = 18 }: { kind: LanDeviceKind; size?: number }) {
  if (kind === "phone") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <rect x="6.5" y="2.5" width="11" height="19" rx="2.4" />
        <path d="M10.5 18.2h3" />
      </svg>
    );
  }
  if (kind === "tv") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <rect x="2.5" y="4.5" width="19" height="13" rx="2.2" />
        <path d="M8 20.5h8" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.85} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="12.5" rx="2.2" />
      <path d="M8 20h8" />
      <path d="M12 16.5V20" />
    </svg>
  );
}

export function deviceKindLabel(kind: LanDeviceKind): string {
  if (kind === "phone") return tr("lan.devicePhone");
  if (kind === "tv") return tr("lan.deviceTv");
  return tr("lan.deviceDesktop");
}

function formatHandoffMeta(payload: LanHandoffPayload): string {
  const parts: string[] = [];
  if (payload.kind === "video" && typeof payload.ep === "number" && payload.ep > 0) {
    parts.push(tr("feed.ep3", payload.ep));
  }
  if (typeof payload.positionSecs === "number" && Number.isFinite(payload.positionSecs) && payload.positionSecs > 0) {
    parts.push(fmtTime(payload.positionSecs));
  }
  return parts.join(" · ");
}

/** Compact peer picker modal/sheet for sending the current video/post to another paired device. */
export default function LanHandoffModal({
  open,
  onClose,
  payload,
  onOpenLanInterconnect,
}: {
  open: boolean;
  onClose: () => void;
  payload: LanHandoffPayload | null;
  onOpenLanInterconnect?: () => void;
}) {
  const { toast } = useStore();
  const [peers, setPeers] = useState<LanDiscoveredPeer[]>([]);
  const [loading, setLoading] = useState(false);
  const [sendingKey, setSendingKey] = useState<string | null>(null);
  const [error, setError] = useState("");

  const loadPeers = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [paired, discovered] = await Promise.all([
        api.lanListPeers().catch(() => [] as LanPairedPeerSummary[]),
        api.lanDiscoverRefresh().catch(() => [] as LanDiscoveredPeer[]),
      ]);
      // Play handoff requires an authenticated v2 paired peer.
      const merged = mergeAndSortLanPeers(discovered, paired).filter(
        (peer) => peer.paired && peer.pairId && peer.protocolVersion !== 1,
      );
      setPeers(merged);
    } catch (err) {
      setError(formatUserError(err, N_("common.failed")));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) {
      setSendingKey(null);
      setError("");
      return undefined;
    }
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    void loadPeers();

    void listen<LanDiscoveredPeer[]>(LAN_EVENTS.peersChanged, (ev) => {
      if (disposed || !Array.isArray(ev.payload)) return;
      void api.lanListPeers()
        .catch(() => [] as LanPairedPeerSummary[])
        .then((paired) => {
          if (disposed) return;
          const merged = mergeAndSortLanPeers(ev.payload, paired).filter(
            (peer) => peer.paired && peer.pairId && peer.protocolVersion !== 1,
          );
          setPeers(merged);
        });
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open, loadPeers]);

  const handleSend = async (peer: LanDiscoveredPeer) => {
    if (!payload || !peer.pairId || sendingKey) return;
    const key = peer.pairId;
    setSendingKey(key);
    setError("");
    try {
      const res = await api.lanSendHandoff({
        pairId: peer.pairId,
        ip: peer.ip || null,
        port: peer.port || null,
        payload,
      });
      const peerName = trDynamic(peer.name);
      if (res.sourceInstalled) {
        toast(tr("lan.handoffSent", peerName), "ok");
      } else {
        toast(`${tr("lan.handoffSent", peerName)} · ${tr("lan.handoffSourceMissing")}`, "info");
      }
      onClose();
    } catch (err) {
      setError(formatUserError(err, N_("common.failed")));
    } finally {
      setSendingKey(null);
    }
  };

  const openManageDevices = () => {
    onClose();
    if (onOpenLanInterconnect) {
      onOpenLanInterconnect();
    } else {
      window.dispatchEvent(new CustomEvent("hg:open-lan-interconnect"));
    }
  };

  const metaLine = payload ? formatHandoffMeta(payload) : "";
  const content = (
    <div className="lan-handoff-picker" data-sheet-body="">
      <DialogHeader
        title={tr("lan.handoffTitle")}
        onClose={onClose}
        closeDisabled={Boolean(sendingKey)}
        actions={
          <Button
            type="button"
            variant="secondary"
            disabled={loading || Boolean(sendingKey)}
            onClick={() => void loadPeers()}
            aria-label={tr("lan.refresh")}
            className="ios-icon-button"
          >
            <IRefresh size={16} />
          </Button>
        }
      />
      <div className="lan-handoff-picker-body">
        {payload && (
          <div className="lan-handoff-preview">
            <span className="lan-handoff-preview-title">
              {payload.title || `#${payload.id}`}
            </span>
            {metaLine && <span className="lan-handoff-preview-time">{metaLine}</span>}
          </div>
        )}

        {error && (
          <div role="alert" className="lan-banner is-error">
            <span>{error}</span>
          </div>
        )}

        <h3 className="lan-handoff-label">{tr("lan.handoffSelectDevice")}</h3>

        {loading && peers.length === 0 ? (
          <div className="lan-handoff-empty">
            <Loader label={tr("lan.handoffSelectDevice")} />
          </div>
        ) : peers.length === 0 ? (
          <div className="lan-handoff-empty">
            <span>{tr("lan.handoffNoDevices")}</span>
            <Button
              type="button"
              variant="primary"
              onClick={openManageDevices}
              className="lan-action-btn"
            >
              {tr("lan.manageDevices")}
            </Button>
          </div>
        ) : (
          <div className="lan-handoff-list">
            {peers.map((peer) => {
              const key = peer.pairId || peer.deviceId || `${peer.ip}:${peer.port}`;
              const busyThis = sendingKey === peer.pairId;
              return (
                <div key={key} className="lan-list-row">
                  <button
                    type="button"
                    disabled={Boolean(sendingKey) || !payload}
                    onClick={() => void handleSend(peer)}
                    className="lan-list-main"
                  >
                    <span className="lan-list-orb">
                      <LanDeviceKindIcon kind={peer.kind} size={18} />
                    </span>
                    <span className="lan-list-copy">
                      <span className="lan-list-name">{trDynamic(peer.name)}</span>
                      <span className="lan-list-sub">
                        <span className={`lan-dot${peer.online ? " is-online" : ""}`} aria-hidden="true" />
                        {" "}
                        {[deviceKindLabel(peer.kind), peer.online ? tr("lan.statusOnline") : "", peer.ip]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                    {busyThis ? <Loader className="w-4 h-4" /> : <LanHandoffIcon size={17} className="text-mut shrink-0" />}
                  </button>
                </div>
              );
            })}
            <Button
              type="button"
              variant="secondary"
              disabled={Boolean(sendingKey)}
              onClick={openManageDevices}
              className="lan-btn-compact w-full mt-2"
            >
              {tr("lan.manageDevices")}
            </Button>
          </div>
        )}
      </div>
    </div>
  );

  if (isMobile) {
    return (
      <Sheet open={open} onClose={onClose} label={tr("lan.handoffTitle")} z="feed-panel-overlay">
        {content}
      </Sheet>
    );
  }
  return (
    <Modal open={open} onClose={onClose} label={tr("lan.handoffTitle")} width={460}>
      {content}
    </Modal>
  );
}

/** Global non-blocking in-app banner shown when a paired device pushes a Play Handoff. */
export function LanHandoffBanner({
  handoff,
  busy = false,
  onDismiss,
  onPlayNow,
  onGoReceiveSource,
}: {
  handoff: LanHandoffEvent | null;
  busy?: boolean;
  onDismiss: () => void;
  onPlayNow: (ev: LanHandoffEvent) => void | Promise<void>;
  onGoReceiveSource: () => void;
}) {
  useEffect(() => {
    if (!handoff) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handoff, busy, onDismiss]);

  if (!handoff) return null;
  const metaLine = formatHandoffMeta(handoff.payload);

  return (
    <div
      className={`lan-handoff-banner-host${isMobile ? "" : " is-desktop"}`}
      role="dialog"
      aria-label={tr("lan.handoffReceived", trDynamic(handoff.fromName))}
    >
      <div className="lan-handoff-banner a-rise">
        <div className="lan-handoff-banner-head">
          <span className="lan-list-orb">
            <LanHandoffIcon size={18} />
          </span>
          <div className="lan-handoff-banner-title">
            {tr("lan.handoffReceived", trDynamic(handoff.fromName))}
          </div>
          <Button
            type="button"
            disabled={busy}
            onClick={onDismiss}
            aria-label={tr("common.close")}
            className="ios-icon-button"
          >
            <IClose size={16} />
          </Button>
        </div>

        <div className="lan-handoff-banner-meta">
          <span className="font-semibold text-on truncate">
            {handoff.payload.title || `#${handoff.payload.id}`}
          </span>
          {metaLine && <span className="lan-badge">{metaLine}</span>}
        </div>

        {!handoff.sourceInstalled && (
          <div className="lan-banner is-warn">
            <span>{tr("lan.handoffSourceMissing")}</span>
          </div>
        )}

        <div className="lan-handoff-banner-actions">
          {handoff.sourceInstalled ? (
            <Button
              type="button"
              variant="primary"
              disabled={busy}
              onClick={() => void onPlayNow(handoff)}
              className="lan-action-btn"
            >
              {busy ? <Loader className="w-4 h-4" /> : <IPlayF size={15} />}
              <span>{tr("lan.handoffPlayNow")}</span>
            </Button>
          ) : (
            <Button
              type="button"
              variant="primary"
              disabled={busy}
              onClick={onGoReceiveSource}
              className="lan-action-btn"
            >
              {tr("lan.handoffGoReceiveSource")}
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={onDismiss}
            className="lan-action-btn"
          >
            {tr("lan.cancel")}
          </Button>
        </div>
      </div>
    </div>
  );
}
