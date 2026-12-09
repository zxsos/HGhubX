import { useEffect, useId, useMemo, useRef, useState } from "react";
import { isMobile } from "../../../shared/api/api";
import { formatUserError } from "../../../shared/api/errorFormat";
import { formatI18nList, formatNamedError, N_, tr, trDynamic } from "../../../shared/i18n";
import type { LanCatalogItem, LanCatalogStatus, LanDiscoveredPeer } from "../../../shared/lan/types";
import type { LanInterconnectHandle } from "../../../shared/lan/useLanInterconnect";
import { IChevronDown, ILayers, IMore, IRefresh, IVertSwap } from "../../../shared/ui/icons";
import { Button, SegmentedControl } from "../../../shared/ui/ios/controls";
import { Loader } from "../../../shared/ui/ios/effects";
import SourceCheckbox from "../SourceCheckbox";

/** Wide layouts have room beside the space, so the first action starts open there. */
const DEFAULT_PANEL: "sources" | null = isMobile ? null : "sources";

type Toast = (message: string, kind?: "ok" | "info") => void;

function catalogStatusLabel(status: LanCatalogStatus): string {
  switch (status) {
    case "new": return tr("lan.statusNew");
    case "upgrade": return tr("lan.statusUpgrade");
    case "same": return tr("lan.statusSame");
    case "older": return tr("lan.statusOlder");
    case "conflict": return tr("lan.statusConflict");
  }
}

function formatAgo(ts?: number | null): string {
  if (!ts) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (diff < 60) return tr("tv.justNow");
  if (diff < 3600) return tr("tvSync.mAgo", Math.floor(diff / 60));
  if (diff < 86400) return tr("tvSync.hAgo", Math.floor(diff / 3600));
  return tr("tvSync.dAgo", Math.floor(diff / 86400));
}

/** Sources the other side lacks or holds an older version of: the default selection. */
function missingOnOtherSide(items: LanCatalogItem[]): string[] {
  return items
    .filter((s) => !s.isDemo && (s.statusWithPeer === "new" || s.statusWithPeer === "upgrade"))
    .map((s) => s.id);
}

function MoreOptions({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="lan-more">
      <button
        type="button"
        className="lan-more-toggle"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{tr("lan.moreOptions")}</span>
        <IChevronDown size={14} className="lan-more-chevron" />
      </button>
      <div id={id} hidden={!open} className="lan-panel-list">
        {children}
      </div>
    </div>
  );
}

export type LanActionDockProps = {
  lan: LanInterconnectHandle;
  peer: LanDiscoveredPeer;
  loggedIn: boolean;
  favoritesUnknown: boolean;
  onRefreshAccount: () => void;
  onMenu: () => void;
  toast: Toast;
};

export default function LanActionDock({
  lan, peer, loggedIn, favoritesUnknown, onRefreshAccount, onMenu, toast,
}: LanActionDockProps) {
  const [panel, setPanel] = useState<"sources" | "sync" | null>(DEFAULT_PANEL);
  const [direction, setDirection] = useState<"send" | "pull">("send");
  const [sendIds, setSendIds] = useState<string[]>([]);
  const [pullIds, setPullIds] = useState<string[]>([]);
  const [overwriteConflicts, setOverwriteConflicts] = useState(false);
  const [syncLibrary, setSyncLibrary] = useState(true);
  const [syncContentPrefs, setSyncContentPrefs] = useState(true);
  const [syncSourceOrg, setSyncSourceOrg] = useState(true);
  const [syncPlaybackPrefs, setSyncPlaybackPrefs] = useState(false);
  const seededRef = useRef<string | null>(null);
  const dockRef = useRef<HTMLElement>(null);
  const panelId = useId();

  const sessionId = lan.activeSession?.sessionId ?? null;
  const catalog = lan.catalog;
  const peerIsStandard = peer.edition === "standard";

  // Seed the default selection once per session: whatever the other side lacks or has older.
  useEffect(() => {
    if (!sessionId || !catalog) {
      if (!sessionId) seededRef.current = null;
      return;
    }
    if (seededRef.current === sessionId) return;
    seededRef.current = sessionId;
    setSendIds(missingOnOtherSide(catalog.localSources));
    setPullIds(missingOnOtherSide(catalog.peerSources));
  }, [sessionId, catalog]);

  // Keep selections pruned to what the catalog still lists.
  useEffect(() => {
    if (!catalog) return;
    const localSet = new Set(catalog.localSources.map((s) => s.id));
    const peerSet = new Set(catalog.peerSources.map((s) => s.id));
    setSendIds((prev) => prev.filter((id) => localSet.has(id)));
    setPullIds((prev) => prev.filter((id) => peerSet.has(id)));
  }, [catalog]);

  useEffect(() => {
    setPanel(DEFAULT_PANEL);
    setDirection("send");
    // On a single column the dock lands below the fold: bring it into view once connected.
    const el = dockRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    const rect = el.getBoundingClientRect();
    if (rect.top < window.innerHeight - 96) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  }, [sessionId]);

  const missingCount = useMemo(
    () => (catalog ? missingOnOtherSide(catalog.localSources).length : 0),
    [catalog],
  );

  const items = catalog ? (direction === "send" ? catalog.localSources : catalog.peerSources) : [];
  const selected = direction === "send" ? sendIds : pullIds;
  const setSelected = direction === "send" ? setSendIds : setPullIds;
  const allSelected = items.length > 0 && items.every((item) => selected.includes(item.id));

  const toggleId = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const runSources = async () => {
    if (!selected.length || lan.busy) return;
    try {
      if (direction === "send") {
        const report = await lan.pushSources(sendIds, { overwriteConflicts, activateFirstIfNone: true });
        if (report.imported.length > 0) toast(tr("lan.sourcesSent", report.imported.length), "ok");
        else if (report.failed.length > 0) {
          toast(
            formatI18nList(report.failed.map((f) => formatNamedError(f.id, formatUserError(f.error, N_("common.failed"))))),
            "info",
          );
        }
        else toast(tr("lan.syncComplete"), "info");
      } else {
        const report = await lan.pullSources(pullIds, { overwriteConflicts });
        if (report.imported.length === 0 && report.failed.length > 0) {
          toast(
            formatI18nList(report.failed.map((f) => formatNamedError(f.id, formatUserError(f.error, N_("common.failed"))))),
            "info",
          );
        } else if (report.imported.length === 0) {
          toast(tr("lan.syncComplete"), "info");
        }
      }
    } catch { /* surfaced via lan.error */ }
  };

  const includeLibraries = !favoritesUnknown && syncLibrary;
  const includeSourceOrg = syncSourceOrg;
  const canSync = includeLibraries || syncContentPrefs || includeSourceOrg || syncPlaybackPrefs;

  const runSync = async () => {
    if (lan.busy || !canSync) return;
    try {
      await lan.syncSelected({
        libraries: includeLibraries,
        contentPrefs: syncContentPrefs,
        sourceOrg: includeSourceOrg,
        playbackPrefs: syncPlaybackPrefs,
      });
    } catch { /* surfaced via lan.error */ }
  };

  const sourcesSub = !catalog
    ? tr("shared.loading")
    : missingCount > 0
      ? tr("lan.sourcesMissingOnPeer", missingCount)
      : tr("lan.sourcesUpToDate");
  const lastSync = formatAgo(peer.lastSyncedAt);
  const syncSub = lastSync ? tr("lan.lastSynced", lastSync) : tr("lan.neverSynced");

  const tile = (key: "sources" | "sync", icon: React.ReactNode, title: string, sub: string) => (
    <button
      type="button"
      className="lan-tile"
      aria-expanded={panel === key}
      aria-controls={panelId}
      onClick={() => setPanel((cur) => (cur === key ? null : key))}
    >
      <span className="lan-tile-icon" aria-hidden="true">{icon}</span>
      <span className="lan-tile-copy">
        <span className="lan-tile-title">{title}</span>
        <span className="lan-tile-sub">{sub}</span>
      </span>
    </button>
  );

  const checkRow = (
    label: string,
    checked: boolean,
    onChange: (on: boolean) => void,
    extra?: { disabled?: boolean; sub?: React.ReactNode; tone?: "danger"; action?: React.ReactNode },
  ) => (
    <div className={`lan-row${extra?.disabled ? " is-disabled" : ""}`}>
      <label className="lan-row-main">
        <SourceCheckbox
          checked={checked}
          disabled={lan.busy || extra?.disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span className="lan-row-copy">
          <span className="lan-row-title">{label}</span>
          {extra?.sub && (
            <span className={`lan-row-sub${extra.tone === "danger" ? " is-danger" : ""}`}>{extra.sub}</span>
          )}
        </span>
      </label>
      {extra?.action}
    </div>
  );

  const sourcesPanel = (
    <>
      <div className="lan-panel-toolbar">
        <SegmentedControl
          className="flex-1 min-w-0"
          aria-label={tr("lan.transferSources")}
          activeIndex={direction === "send" ? 0 : 1}
        >
          <Button type="button" aria-pressed={direction === "send"} onClick={() => setDirection("send")}>
            {tr("lan.sendSources")}
          </Button>
          <Button type="button" aria-pressed={direction === "pull"} onClick={() => setDirection("pull")}>
            {tr("lan.pullSources")}
          </Button>
        </SegmentedControl>
        <Button
          type="button"
          disabled={lan.busy}
          onClick={() => void lan.loadCatalog()}
          aria-label={tr("lan.refresh")}
          title={tr("lan.refresh")}
          className="ios-icon-button"
        >
          <IRefresh size={15} />
        </Button>
      </div>

      {!catalog ? (
        <div className="lan-panel-empty"><Loader label={tr("shared.loading")} /></div>
      ) : items.length === 0 ? (
        <div className="lan-panel-empty">{tr("lan.noSourcesAvailable")}</div>
      ) : (
        <>
          <div className="lan-list-head">
            <button
              type="button"
              className="lan-text-btn"
              disabled={lan.busy}
              onClick={() => setSelected(allSelected ? [] : items.map((i) => i.id))}
            >
              {allSelected ? tr("lan.deselectAll") : tr("lan.selectAll")}
            </button>
          </div>
          <div className="lan-panel-list lan-source-list">
            {items.map((item) => (
              <label key={item.id} className="lan-row lan-row-main">
                <SourceCheckbox
                  checked={selected.includes(item.id)}
                  disabled={lan.busy}
                  onChange={() => toggleId(item.id)}
                />
                <span className="lan-row-copy">
                  <span className="lan-row-title">
                    <span className="truncate">{item.name}</span>
                    <span className="lan-row-version">v{item.version}</span>
                  </span>
                </span>
                <span className={`lan-badge is-${item.statusWithPeer}`}>{catalogStatusLabel(item.statusWithPeer)}</span>
              </label>
            ))}
          </div>
        </>
      )}

      <MoreOptions>
        {checkRow(tr("lan.overwriteConflicts"), overwriteConflicts, setOverwriteConflicts)}
      </MoreOptions>

      <Button
        type="button"
        variant="primary"
        disabled={lan.busy || selected.length === 0}
        onClick={() => void runSources()}
        className="lan-action-btn w-full"
      >
        {lan.busy && <Loader className="w-4 h-4" />}
        <span>{direction === "send" ? tr("lan.sendCount", sendIds.length) : tr("lan.pullCount", pullIds.length)}</span>
      </Button>
    </>
  );

  const syncPanel = (
    <>
      <div className="lan-panel-list">
        {checkRow(tr("lan.syncLibrary"), includeLibraries, setSyncLibrary, {
          disabled: favoritesUnknown,
          tone: favoritesUnknown ? "danger" : undefined,
          sub: favoritesUnknown
            ? tr("lan.favoritesUnknownHint")
            : loggedIn && syncLibrary
              ? tr("lan.loggedInAccountHint")
              : null,
          action: favoritesUnknown ? (
            <Button
              type="button"
              variant="secondary"
              disabled={lan.busy}
              onClick={onRefreshAccount}
              className="lan-btn-compact shrink-0"
            >
              {tr("lan.refresh")}
            </Button>
          ) : null,
        })}
        {checkRow(tr("lan.syncContentPrefs"), syncContentPrefs, setSyncContentPrefs)}
        {checkRow(peerIsStandard ? tr("lan.syncSourceOrg") : tr("lan.syncPinnedSources"), syncSourceOrg, setSyncSourceOrg)}
      </div>

      <MoreOptions>
        {checkRow(tr("lan.syncPlaybackPrefs"), syncPlaybackPrefs, setSyncPlaybackPrefs)}
      </MoreOptions>

      <Button
        type="button"
        variant="primary"
        disabled={lan.busy || !canSync}
        onClick={() => void runSync()}
        className="lan-action-btn w-full"
      >
        {lan.busy && <Loader className="w-4 h-4" />}
        <span>{lan.busy ? tr("lan.syncing") : tr("lan.startSync")}</span>
      </Button>
    </>
  );

  return (
    <section ref={dockRef} className="lan-dock" aria-label={tr("lan.connectedTo", trDynamic(peer.name))}>
      <div className="lan-dock-head">
        <span className="lan-dot is-online" aria-hidden="true" />
        <span className="lan-dock-title">{tr("lan.connectedTo", trDynamic(peer.name))}</span>
        <Button
          type="button"
          onClick={onMenu}
          aria-label={tr("lan.moreActions")}
          title={tr("lan.moreActions")}
          className="ios-icon-button lan-dock-more"
        >
          <IMore size={16} />
        </Button>
      </div>
      <div className="lan-dock-tiles">
        {tile("sources", <ILayers size={19} />, tr("lan.transferSources"), sourcesSub)}
        {tile("sync", <IVertSwap size={19} />, tr("lan.syncData"), syncSub)}
      </div>
      {panel && (
        <div id={panelId} className="lan-panel" role="region" aria-label={panel === "sources" ? tr("lan.transferSources") : tr("lan.syncData")}>
          {panel === "sources" ? sourcesPanel : syncPanel}
        </div>
      )}
    </section>
  );
}
