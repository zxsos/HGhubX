import { useEffect, useRef } from "react";
import { Button } from "./ios/controls";
import { hasBrowsableSourceOrigin, type SourceCookiesUpdatedEvent } from "../api/api";
import { isSiteAccessError } from "../api/errorFormat";
import { isDemoOfflineSource } from "../lib/demoSource";
import { useSourceState } from "../model/store";
import {
  getQuickOverlay,
  openLinePicker,
  openProxySettings,
  openSiteAccess,
  openSourceSwitcher,
} from "../model/quickOverlays";
import { tr } from "../i18n";

export function ErrorRecoveryActions({
  variant = "surface",
  compact = false,
  disabled = false,
  error,
  needsSiteAccess,
  onRetry,
  className = "",
}: {
  variant?: "overlay" | "surface";
  compact?: boolean;
  disabled?: boolean;
  error?: unknown;
  needsSiteAccess?: boolean;
  onRetry?: () => void;
  className?: string;
}) {
  const source = useSourceState() as ReturnType<typeof useSourceState> | null;
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;

  const activeSource = source?.activeSource ?? null;
  const siteAccessSourceId =
    activeSource && !isDemoOfflineSource(activeSource) && hasBrowsableSourceOrigin(activeSource.origins)
      ? activeSource.id
      : null;

  useEffect(() => {
    if (!siteAccessSourceId || disabled || !onRetryRef.current) return undefined;
    const onCookiesUpdated = (event: Event) => {
      if (getQuickOverlay() === "siteAccess") return;
      const detail = (event as CustomEvent<SourceCookiesUpdatedEvent>).detail;
      if (!detail || !detail.fromLan || !(detail.cookieCount > 0)) return;
      if (detail.sourceId && detail.sourceId !== siteAccessSourceId) return;
      onRetryRef.current?.();
    };
    window.addEventListener("hg:source-cookies-updated", onCookiesUpdated);
    return () => window.removeEventListener("hg:source-cookies-updated", onCookiesUpdated);
  }, [siteAccessSourceId, disabled]);

  if (!source) return null;

  const { capabilities, sourceState, sourceStateStatus } = source;
  const canSwitchLines = capabilities.lines;
  const canSwitchSources =
    sourceStateStatus === "ready"
    && sourceState !== null
    && sourceState !== "unsupported"
    && sourceState.sources.length > 1;
  const siteAccessRecommended = Boolean(
    siteAccessSourceId && (needsSiteAccess || (error !== undefined && error !== null && isSiteAccessError(error))),
  );

  const btnClass = variant === "overlay"
    ? compact
      ? "hg-recovery-btn is-overlay is-compact pressable"
      : "hg-recovery-btn is-overlay pressable"
    : compact
      ? "hg-recovery-btn is-surface is-compact pressable"
      : "hg-recovery-btn is-surface pressable";

  const primarySiteAccessClass = compact
    ? "hg-recovery-btn is-compact bg-primary text-on-primary border border-transparent pressable"
    : "hg-recovery-btn bg-primary text-on-primary border border-transparent pressable";

  const handleOpenSiteAccess = () => {
    if (!siteAccessSourceId) return;
    openSiteAccess(siteAccessSourceId, onRetry ? () => onRetryRef.current?.() : undefined);
  };

  const siteAccessButton = siteAccessSourceId ? (
    <Button
      type="button"
      variant={siteAccessRecommended ? "primary" : undefined}
      data-site-access-primary={siteAccessRecommended ? "true" : undefined}
      disabled={disabled}
      className={siteAccessRecommended ? primarySiteAccessClass : btnClass}
      onClick={handleOpenSiteAccess}
    >
      {tr("source.siteAccess")}
    </Button>
  ) : null;

  return (
    <div
      role="group"
      aria-label={tr("shared.quickRecoveryActions")}
      data-error-recovery-actions
      className={`hg-recovery-actions flex flex-wrap items-center justify-center gap-2 ${className}`.trim()}
    >
      {siteAccessRecommended && siteAccessButton}
      {canSwitchLines && (
        <Button type="button" disabled={disabled} className={btnClass} onClick={openLinePicker}>
          {tr("common.switchLine")}
        </Button>
      )}
      {canSwitchSources && (
        <Button type="button" disabled={disabled} className={btnClass} onClick={openSourceSwitcher}>
          {tr("common.switchSource")}
        </Button>
      )}
      {!siteAccessRecommended && siteAccessButton}
      <Button type="button" disabled={disabled} className={btnClass} onClick={openProxySettings}>
        {tr("app.proxySettings")}
      </Button>
    </div>
  );
}
