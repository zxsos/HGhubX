import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  BUILTIN_LOCALE,
  downloadAndApplyLocale,
  refreshLocaleRegistry,
  setLocale,
  tr,
  useLocaleCatalog,
  type DownloadTaskState,
  type LocaleMeta,
} from "../i18n";
import type { I18nRegistryPack } from "../api/api";
import { registerOverlayBack } from "../lib/back";
import { getFullscreenElement, onFullscreenChange } from "../lib/fullscreen";
import {
  readLocaleBarDismissed,
  STORAGE_KEYS,
  writeLocaleBarDismissed,
} from "../storage/storage";
import { ICheck, IChevronUp, IClose, IGlobe, IRefresh } from "./icons";
import "../../styles/quick-language-bar.css";

export type QuickLanguageSurface = "agreement" | "launch" | "tv-agreement" | "tv-launch";

export interface QuickLanguageBarProps {
  surface: QuickLanguageSurface;
  tv?: boolean;
  /** Hide while watching fullscreen/locked/detail playback, inside Settings, or behind modals. */
  suppressed?: boolean;
  /** Lift above the floating bottom TabBar on Standard mobile shell. */
  aboveMobileTabBar?: boolean;
}

/* ---- Dismiss state store (hghubx_locale_bar_dismissed_v1, immune to cache clear) ---- */
let dismissedMemory: boolean | null = null;
const dismissListeners = new Set<() => void>();
let dismissStorageBound = false;

function ensureDismissStorageListener() {
  if (dismissStorageBound || typeof window === "undefined") return;
  dismissStorageBound = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEYS.localeBarDismissed && event.key !== null) return;
    dismissedMemory = readLocaleBarDismissed();
    dismissListeners.forEach((fn) => fn());
  });
}

function getDismissedSnapshot(): boolean {
  if (dismissedMemory === null) dismissedMemory = readLocaleBarDismissed();
  return dismissedMemory;
}

function subscribeDismissed(listener: () => void): () => void {
  ensureDismissStorageListener();
  dismissListeners.add(listener);
  return () => {
    dismissListeners.delete(listener);
  };
}

function dismissLocaleBar(): void {
  dismissedMemory = true;
  writeLocaleBarDismissed(true);
  dismissListeners.forEach((fn) => fn());
}

function useLocaleBarDismissed(): boolean {
  return useSyncExternalStore(subscribeDismissed, getDismissedSnapshot, () => false);
}

/* ---- Local SVG icon matching src/shared/ui/icons.tsx stroke style ---- */
function IDownload({ size = 15, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 4v11" />
      <path d="m7.5 11.5 4.5 4.5 4.5-4.5" />
      <path d="M5 19.5h14" />
    </svg>
  );
}

function formatPackSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function fallbackLocaleLabel(code: string, registryPacks?: I18nRegistryPack[]): string {
  const fromReg = registryPacks?.find((p) => p.locale === code);
  if (fromReg?.nativeName) return fromReg.nativeName;
  if (code === "zh-TW") return "繁體中文";
  if (code === "en") return "English";
  if (code === BUILTIN_LOCALE) return "简体中文";
  return code;
}

function isDownloadActive(task?: DownloadTaskState): boolean {
  return Boolean(
    task &&
      (task.phase === "connecting" ||
        task.phase === "downloading" ||
        task.phase === "verifying" ||
        task.phase === "saving"),
  );
}

function DownloadProgressBadge({ task }: { task: DownloadTaskState }) {
  if (task.phase === "verifying" || task.phase === "saving") {
    return (
      <span className="qlb-dl-pill">
        <span className="qlb-spinner" aria-hidden="true" />
        <span>{tr("校验中…")}</span>
      </span>
    );
  }
  const hasPercent = typeof task.percent === "number" && Number.isFinite(task.percent);
  const clamped = hasPercent ? Math.max(0, Math.min(100, Math.round(task.percent!))) : null;
  return (
    <span className="qlb-dl-pill">
      <span className="qlb-dl-bar" aria-hidden="true">
        <span
          className={clamped === null ? "qlb-dl-fill is-indeterminate" : "qlb-dl-fill"}
          style={clamped === null ? undefined : { width: `${clamped}%` }}
        />
      </span>
      <span>{clamped === null ? tr("下载中…") : `${clamped}%`}</span>
    </span>
  );
}

export default function QuickLanguageBar({
  surface,
  tv = false,
  suppressed = false,
  aboveMobileTabBar = false,
}: QuickLanguageBarProps) {
  const catalog = useLocaleCatalog();
  const dismissed = useLocaleBarDismissed();
  const [open, setOpen] = useState(false);
  const [switchError, setSwitchError] = useState("");
  const [docFullscreen, setDocFullscreen] = useState(() => Boolean(getFullscreenElement()));
  const popoverId = useId();
  const rootRef = useRef<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(false);
  const restoreFocusOnCloseRef = useRef(false);
  const registryStatusRef = useRef(catalog.registryStatus);
  registryStatusRef.current = catalog.registryStatus;

  const isAgreement = surface === "agreement" || surface === "tv-agreement";
  const isTvSurface = tv || surface === "tv-agreement" || surface === "tv-launch";
  const canDismiss = !isAgreement;
  const hidden = suppressed || (!isAgreement && (dismissed || docFullscreen));

  useEffect(() => {
    if (isAgreement || isTvSurface) return undefined;
    return onFullscreenChange(() => setDocFullscreen(Boolean(getFullscreenElement())));
  }, [isAgreement, isTvSurface]);

  const restoreTriggerFocus = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger?.isConnected) return;
    trigger.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if ((!active || active === document.body) && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    });
  }, []);

  const closePopover = useCallback((restoreFocus: boolean) => {
    restoreFocusOnCloseRef.current = restoreFocus;
    setOpen(false);
    setSwitchError("");
  }, []);

  // If the bar becomes hidden while open, close immediately so no stale overlay back handler lingers.
  useEffect(() => {
    if (hidden && open) {
      restoreFocusOnCloseRef.current = false;
      setOpen(false);
      setSwitchError("");
    }
  }, [hidden, open]);

  // Lazy-fetch official registry ONLY when user opens the popover (zero network on Agreement mount).
  useEffect(() => {
    if (!open) return;
    if (registryStatusRef.current === "idle" || registryStatusRef.current === "error") {
      void refreshLocaleRegistry(false);
    }
  }, [open]);

  // Register overlay back handler while open (handles Escape/Android/HarmonyOS/TV Back first).
  useEffect(() => {
    if (!open) return undefined;
    return registerOverlayBack(() => {
      closePopover(true);
      return true;
    });
  }, [open, closePopover]);

  // Outside pointer click closes popover on Standard desktop/mobile.
  useEffect(() => {
    if (!open || isTvSurface) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      closePopover(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, isTvSurface, closePopover]);

  // Focus first/active option on TV open, and restore focus to trigger cleanly after popover unmounts.
  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      if (isTvSurface && popoverRef.current) {
        const preferred =
          popoverRef.current.querySelector<HTMLElement>("[data-tv-initial], [aria-current='true']") ||
          popoverRef.current.querySelector<HTMLElement>("[data-tv-focus]:not(:disabled)");
        preferred?.focus({ preventScroll: true });
      }
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      if (restoreFocusOnCloseRef.current) {
        restoreFocusOnCloseRef.current = false;
        restoreTriggerFocus();
      }
    }
  }, [open, isTvSurface, restoreTriggerFocus]);

  const installedSet = useMemo(
    () => new Set(catalog.installed.map((item) => item.code)),
    [catalog.installed],
  );

  const downloadable = useMemo(() => {
    const raw = catalog.registry?.packs ?? [];
    const list = raw.filter((pack) => pack.locale !== BUILTIN_LOCALE && !installedSet.has(pack.locale));
    const rec = catalog.recommendedLocale;
    return [...list].sort((a, b) => {
      const aRec = rec && a.locale === rec ? 0 : 1;
      const bRec = rec && b.locale === rec ? 0 : 1;
      if (aRec !== bRec) return aRec - bRec;
      const aOfficial = a.tier === "official" ? 0 : 1;
      const bOfficial = b.tier === "official" ? 0 : 1;
      if (aOfficial !== bOfficial) return aOfficial - bOfficial;
      return a.locale.localeCompare(b.locale);
    });
  }, [catalog.registry, installedSet, catalog.recommendedLocale]);

  const activeCoverage = catalog.activeMeta.coverage;
  const showPillCoverage =
    typeof activeCoverage === "number" && Number.isFinite(activeCoverage) && activeCoverage < 100;
  const showRestoreCue = Boolean(
    catalog.missingSavedLocale &&
      catalog.missingSavedLocale !== BUILTIN_LOCALE &&
      !installedSet.has(catalog.missingSavedLocale),
  );

  const handleSelectInstalled = async (meta: LocaleMeta) => {
    setSwitchError("");
    if (meta.code === catalog.locale) {
      closePopover(true);
      return;
    }
    try {
      await setLocale(meta.code);
      closePopover(true);
    } catch (err) {
      setSwitchError(err instanceof Error && err.message ? err.message : tr("切换语言失败"));
    }
  };

  const handleDownloadAndApply = async (localeCode: string) => {
    if (isDownloadActive(catalog.downloads[localeCode])) return;
    setSwitchError("");
    try {
      const ok = await downloadAndApplyLocale(localeCode);
      if (ok) closePopover(true);
    } catch (err) {
      setSwitchError(err instanceof Error && err.message ? err.message : tr("下载失败，点击重试"));
    }
  };

  const handlePopoverKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isTvSurface) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePopover(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") {
      return;
    }
    const items = Array.from(
      popoverRef.current?.querySelectorAll<HTMLButtonElement>("button.qlb-item:not(:disabled)") ?? [],
    );
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") {
      items[0].focus();
    } else if (event.key === "End") {
      items[items.length - 1].focus();
    } else if (event.key === "ArrowDown") {
      items[index < 0 ? 0 : (index + 1) % items.length].focus();
    } else {
      items[index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length].focus();
    }
  };

  if (hidden) return null;

  const missingCode = showRestoreCue ? catalog.missingSavedLocale! : null;
  const missingTask = missingCode ? catalog.downloads[missingCode] : undefined;
  const missingBusy = Boolean(catalog.autoRecovering || isDownloadActive(missingTask));
  const missingLabel = missingCode ? fallbackLocaleLabel(missingCode, catalog.registry?.packs) : "";

  const rootClass = [
    "qlb-root",
    isAgreement ? "is-agreement" : "is-launch",
    isTvSurface ? "is-tv" : "",
    !isAgreement && !isTvSurface && aboveMobileTabBar ? "is-above-tabbar" : "",
    open ? "is-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const innerContent = (
    <div className="qlb-dock">
      {open && isTvSurface && (
        <div
          className="qlb-tv-scrim"
          aria-hidden="true"
          onClick={() => closePopover(true)}
        />
      )}

      <div
        className={canDismiss ? "qlb-pill-group has-dismiss" : "qlb-pill-group"}
        data-tv-region={isTvSurface ? "qlb-dock" : undefined}
        data-tv-columns={isTvSurface ? (canDismiss ? "2" : "1") : undefined}
      >
        <button
          ref={triggerRef}
          type="button"
          className="qlb-trigger"
          aria-label="Language / 界面语言"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          data-lang-trigger=""
          data-tv-focus={isTvSurface ? "qlb-trigger" : undefined}
          onClick={() => {
            setSwitchError("");
            setOpen((prev) => !prev);
          }}
        >
          <IGlobe size={16} className="qlb-globe" />
          <span className="qlb-label">{catalog.activeMeta.label}</span>
          {showPillCoverage && <span className="qlb-badge qlb-badge-cov">{activeCoverage}%</span>}
          {showRestoreCue && <span className="qlb-restore-dot" aria-hidden="true" />}
          <IChevronUp size={15} className={open ? "qlb-chevron is-open" : "qlb-chevron"} />
        </button>

        {canDismiss && (
          <>
            <span className="qlb-pill-sep" aria-hidden="true" />
            <button
              type="button"
              className="qlb-dismiss"
              aria-label={tr("收起语言快捷切换")}
              title={tr("收起语言快捷切换")}
              data-lang-dismiss=""
              data-tv-focus={isTvSurface ? "qlb-dismiss" : undefined}
              onClick={() => {
                setOpen(false);
                dismissLocaleBar();
              }}
            >
              <IClose size={14} />
            </button>
          </>
        )}
      </div>

      {open && (
        <div
          ref={popoverRef}
          id={popoverId}
          className="qlb-popover"
          role="dialog"
          aria-label="Language / 界面语言"
          data-lang-popover=""
          data-tv-modal={isTvSurface ? "locale-picker" : undefined}
          onKeyDown={handlePopoverKeyDown}
        >
          <div
            className="qlb-scroll"
            data-tv-region={isTvSurface ? "locale-picker-list" : undefined}
            data-tv-columns={isTvSurface ? "1" : undefined}
          >
            {switchError && (
              <div className="qlb-inline-error" role="alert">
                {switchError}
              </div>
            )}

            {missingCode && (
              <div className="qlb-restore-row">
                <div className="qlb-restore-copy">
                  <span className="qlb-restore-title">{tr("恢复上次语言")}</span>
                  <span className="qlb-restore-sub">{missingLabel}</span>
                </div>
                {missingTask && isDownloadActive(missingTask) ? (
                  <DownloadProgressBadge task={missingTask} />
                ) : (
                  <button
                    type="button"
                    className="qlb-action-btn"
                    data-tv-focus={isTvSurface ? "qlb-restore" : undefined}
                    disabled={missingBusy}
                    aria-label={tr("恢复 {0}", missingLabel)}
                    onClick={() => void handleDownloadAndApply(missingCode)}
                  >
                    {missingBusy ? tr("下载中…") : tr("恢复")}
                  </button>
                )}
              </div>
            )}

            <div className="qlb-group-head">
              <span>{tr("已安装")}</span>
              <span className="qlb-count">{catalog.installed.length}</span>
            </div>

            {catalog.installed.map((meta) => {
              const isCurrent = meta.code === catalog.locale;
              const isRecommended = catalog.recommendedLocale === meta.code && !isCurrent;
              const cov = meta.coverage;
              const hasPartial = typeof cov === "number" && Number.isFinite(cov) && cov < 100;
              return (
                <button
                  key={meta.code}
                  type="button"
                  className={isCurrent ? "qlb-item is-selected" : "qlb-item"}
                  aria-current={isCurrent ? "true" : undefined}
                  data-qlb-locale={meta.code}
                  data-tv-focus={isTvSurface ? `qlb-pack-${meta.code}` : undefined}
                  data-tv-initial={isTvSurface && isCurrent ? "" : undefined}
                  onClick={() => void handleSelectInstalled(meta)}
                >
                  <span className="qlb-item-left">
                    <span className="qlb-item-name">
                      <span>{meta.label}</span>
                      {meta.builtin && <span className="qlb-badge qlb-badge-builtin">{tr("内置")}</span>}
                      {isRecommended && <span className="qlb-badge qlb-badge-rec">{tr("推荐")}</span>}
                    </span>
                    {meta.englishName && meta.englishName !== meta.label && (
                      <span className="qlb-item-sub">{meta.englishName}</span>
                    )}
                  </span>
                  <span className="qlb-item-right">
                    {hasPartial && <span className="qlb-badge qlb-badge-cov">{cov}%</span>}
                    {isCurrent && (
                      <span className="qlb-badge qlb-badge-active">
                        <ICheck size={12} />
                        <span>{tr("当前")}</span>
                      </span>
                    )}
                  </span>
                </button>
              );
            })}

            <div className="qlb-group-head is-second">
              <span>{tr("可下载语言")}</span>
              <span className="qlb-group-tools">
                {catalog.registry && <span className="qlb-count">{downloadable.length}</span>}
                <button
                  type="button"
                  className="qlb-icon-btn"
                  aria-label={tr("刷新语言列表")}
                  title={tr("刷新")}
                  disabled={catalog.registryStatus === "loading"}
                  data-tv-focus={isTvSurface ? "qlb-refresh" : undefined}
                  onClick={() => void refreshLocaleRegistry(true)}
                >
                  <IRefresh size={13} />
                </button>
              </span>
            </div>

            {catalog.registryStatus === "loading" && !catalog.registry && (
              <div className="qlb-state-row" role="status">
                <span className="qlb-spinner" aria-hidden="true" />
                <span>{tr("正在加载…")}</span>
              </div>
            )}

            {catalog.registryStatus === "error" && (
              <div className="qlb-error-box" role="alert">
                <span className="qlb-error-text">
                  {catalog.registryError || tr("语言列表加载失败")}
                </span>
                <button
                  type="button"
                  className="qlb-action-btn"
                  data-tv-focus={isTvSurface ? "qlb-retry" : undefined}
                  onClick={() => void refreshLocaleRegistry(true)}
                >
                  {tr("重试")}
                </button>
              </div>
            )}

            {catalog.registry && downloadable.length === 0 && (
              <div className="qlb-state-row" role="status">
                <span>{tr("已安装全部可用语言")}</span>
              </div>
            )}

            {downloadable.map((pack) => {
              const task = catalog.downloads[pack.locale];
              const active = isDownloadActive(task);
              const failed = task?.phase === "error";
              const isRecommended = catalog.recommendedLocale === pack.locale;
              const sizeText = formatPackSize(pack.sizeBytes);
              const hasPartial = Number.isFinite(pack.coverage) && pack.coverage < 100;
              const subParts = [
                pack.name && pack.name !== pack.nativeName ? pack.name : "",
                sizeText,
              ].filter(Boolean);

              return (
                <button
                  key={pack.locale}
                  type="button"
                  className="qlb-item"
                  disabled={active}
                  aria-busy={active || undefined}
                  aria-label={tr("下载 {0}", pack.nativeName)}
                  data-qlb-locale={pack.locale}
                  data-tv-focus={isTvSurface ? `qlb-pack-${pack.locale}` : undefined}
                  onClick={() => void handleDownloadAndApply(pack.locale)}
                >
                  <span className="qlb-item-left">
                    <span className="qlb-item-name">
                      <span>{pack.nativeName}</span>
                      {isRecommended && <span className="qlb-badge qlb-badge-rec">{tr("推荐")}</span>}
                      {hasPartial && <span className="qlb-badge qlb-badge-cov">{pack.coverage}%</span>}
                    </span>
                    {failed ? (
                      <span className="qlb-item-err" role="alert">
                        {task.error || tr("下载失败，点击重试")}
                      </span>
                    ) : subParts.length > 0 ? (
                      <span className="qlb-item-sub">{subParts.join(" · ")}</span>
                    ) : null}
                  </span>
                  <span className="qlb-item-right">
                    {active && task ? (
                      <DownloadProgressBadge task={task} />
                    ) : (
                      <span className="qlb-dl-icon" aria-hidden="true">
                        <IDownload size={15} />
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );

  // On TV launch, wrap in <nav> so src/tv/remote.ts restoreFocus() keeps initial
  // page focus on primary shelves/content instead of jumping to the floating dock.
  if (surface === "tv-launch") {
    return (
      <nav
        ref={(el) => {
          rootRef.current = el;
        }}
        className={rootClass}
        aria-label="Language / 界面语言"
      >
        {innerContent}
      </nav>
    );
  }

  return (
    <div
      ref={(el) => {
        rootRef.current = el;
      }}
      className={rootClass}
    >
      {innerContent}
    </div>
  );
}
