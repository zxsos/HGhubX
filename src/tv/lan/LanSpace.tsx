import type { CSSProperties } from "react";
import { tr, trDynamic } from "../../shared/i18n";
import type { LanDeviceKind, LanDiscoveredPeer } from "../../shared/lan/types";

/** Peers that fit on the arc; more than this falls back to one scrolling row. */
const ARC_MAX = 4;
/** Arc geometry in stage percentages (the SVG uses the same coordinate box). */
const CX = 50;
const CY = 67;
const RX = 40;
const RY = 51;
const ORBIT_INNER = 0.62;

export function deviceKindLabel(kind: LanDeviceKind): string {
  if (kind === "phone") return tr("lan.devicePhone");
  if (kind === "desktop") return tr("lan.deviceDesktop");
  return tr("lan.deviceTv");
}

export function peerStableKey(peer: LanDiscoveredPeer): string {
  return peer.deviceId || peer.pairId || `${peer.ip}:${peer.port}`;
}

/** Authored device glyphs, one stroke weight, drawn on a 24-unit grid. */
export function DeviceGlyph({ kind }: { kind: LanDeviceKind }) {
  return (
    <svg className="tv-lan-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {kind === "phone" ? (
        <>
          <rect x="7" y="2.75" width="10" height="18.5" rx="2.4" />
          <path d="M10.75 18.1h2.5" />
        </>
      ) : kind === "desktop" ? (
        <>
          <rect x="3" y="4" width="18" height="12" rx="1.8" />
          <path d="M12 16v4M8.5 20.25h7" />
        </>
      ) : (
        <>
          <rect x="2.5" y="5.5" width="19" height="12.5" rx="2" />
          <path d="M8 21h8M9 2.75l3 2.6 3-2.6" />
        </>
      )}
    </svg>
  );
}

function arcPoint(t: number, scale = 1): { x: number; y: number } {
  const x = CX + RX * scale * t;
  const y = CY - RY * scale * Math.sqrt(Math.max(0, 1 - t * t));
  return { x, y };
}

function arcSpread(count: number): number[] {
  if (count <= 1) return [0];
  const span = count === 2 ? 0.46 : count === 3 ? 0.78 : 0.86;
  return Array.from({ length: count }, (_, i) => -span + (2 * span * i) / (count - 1));
}

type Props = {
  peers: LanDiscoveredPeer[];
  offline: LanDiscoveredPeer[];
  selfName: string;
  selfIp: string;
  isConnected: (peer: LanDiscoveredPeer) => boolean;
  onPeer: (peer: LanDiscoveredPeer) => void;
  onSelf: () => void;
  busy: boolean;
};

export default function LanSpace({ peers, offline, selfName, selfIp, isConnected, onPeer, onSelf, busy }: Props) {
  const dense = peers.length > ARC_MAX;
  const spread = dense ? [] : arcSpread(peers.length);
  const empty = peers.length === 0;
  const connectedIndex = dense ? -1 : peers.findIndex(isConnected);
  const connectedPoint = connectedIndex >= 0 ? arcPoint(spread[connectedIndex]) : null;

  const nodeStatus = (peer: LanDiscoveredPeer, connected: boolean) => {
    if (connected) return { text: tr("lan.statusConnected"), tone: "is-connected" };
    if (peer.protocolVersion === 1 && !peer.paired) return { text: tr("lan.legacyTv"), tone: "is-legacy" };
    if (peer.paired) return { text: tr("lan.statusPaired"), tone: "is-paired" };
    return { text: tr("lan.statusOnline"), tone: "is-nearby" };
  };

  return (
    <div className={`tv-lan-space${empty ? " is-empty" : ""}${dense ? " is-dense" : ""}`}>
      <div className="tv-lan-stage">
        <svg className="tv-lan-orbits" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <ellipse className="tv-lan-orbit is-outer" cx={CX} cy={CY} rx={RX} ry={RY} vectorEffect="non-scaling-stroke" />
          <ellipse className="tv-lan-orbit is-inner" cx={CX} cy={CY} rx={RX * ORBIT_INNER} ry={RY * ORBIT_INNER} vectorEffect="non-scaling-stroke" />
          {connectedPoint && (
            <line
              className="tv-lan-link"
              x1={connectedPoint.x}
              y1={connectedPoint.y}
              x2={CX}
              y2={CY}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>

        {empty && <p className="tv-lan-space-empty" role="status">{tr("lan.emptyHint")}</p>}

        {!empty && (
          <div
            className="tv-lan-nodes"
            data-tv-region="lan-space"
            data-tv-columns={String(peers.length)}
            data-tv-scroll-id={dense ? "lan-space-row" : undefined}
          >
            {peers.map((peer, idx) => {
              const key = peerStableKey(peer);
              const connected = isConnected(peer);
              const status = nodeStatus(peer, connected);
              const point = dense ? null : arcPoint(spread[idx]);
              const style: CSSProperties | undefined = point ? { left: `${point.x}%`, top: `${point.y}%` } : undefined;
              return (
                <button
                  key={key}
                  type="button"
                  className={`tv-lan-node ${status.tone}`}
                  style={style}
                  data-tv-focus={`lan-peer-${key}`}
                  aria-busy={busy || undefined}
                  aria-label={tr("lan.peerAriaLabel", trDynamic(peer.name), deviceKindLabel(peer.kind), status.text)}
                  onClick={() => onPeer(peer)}
                >
                  <span className="tv-lan-orb">
                    <DeviceGlyph kind={peer.kind} />
                    {peer.paired && <i className="tv-lan-orb-dot" aria-hidden="true" />}
                  </span>
                  <span className="tv-lan-node-name">{trDynamic(peer.name)}</span>
                  <span className="tv-lan-node-sub">
                    <span className="tv-lan-node-status">{status.text}</span>
                    {peer.ip && <span className="tv-lan-node-ip">{peer.ip}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="tv-lan-self-anchor" style={{ left: `${CX}%`, top: `${CY}%` }} data-tv-region="lan-self">
          <button
            type="button"
            className="tv-lan-self"
            data-tv-focus="lan-edit-name"
            aria-label={tr("lan.peerAriaLabel", selfName, tr("lan.thisDevice"), tr("lan.editName"))}
            onClick={onSelf}
          >
            <span className="tv-lan-orb is-self">
              <DeviceGlyph kind="tv" />
            </span>
            <span className="tv-lan-node-name">{selfName}</span>
            <span className="tv-lan-node-sub">
              <span className="tv-lan-self-meta">
                {selfIp ? `${tr("lan.thisDevice")} · ${selfIp}` : tr("lan.thisDevice")}
              </span>
              <span className="tv-lan-self-edit">{tr("lan.editName")}</span>
            </span>
          </button>
        </div>
      </div>

      {offline.length > 0 && (
        <div className="tv-lan-offline">
          <span className="tv-lan-offline-label">{tr("lan.sectionPairedOffline")}</span>
          <div className="tv-lan-offline-list" data-tv-region="lan-offline" data-tv-columns={String(offline.length)}>
            {offline.map((peer) => {
              const key = peerStableKey(peer);
              return (
                <button
                  key={key}
                  type="button"
                  className="tv-lan-offline-chip"
                  data-tv-focus={`lan-peer-${key}`}
                  aria-label={tr("lan.peerAriaLabel", trDynamic(peer.name), deviceKindLabel(peer.kind), tr("lan.sectionPairedOffline"))}
                  onClick={() => onPeer(peer)}
                >
                  <DeviceGlyph kind={peer.kind} />
                  <span>{trDynamic(peer.name)}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
