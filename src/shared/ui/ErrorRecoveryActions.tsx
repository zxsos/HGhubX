import { Button } from "./ios/controls";
import { useSourceState, useToast } from "../model/store";
import { openLinePicker, openProxySettings, openSourceSwitcher } from "../model/quickOverlays";
import { formatUserError } from "../api/errorFormat";
import { tr } from "../i18n";
import { hasBrowsableSourceOrigin, openSourceBrowser } from "../lib/sourceBrowser";

export function ErrorRecoveryActions({
  variant = "surface",
  compact = false,
  disabled = false,
  className = "",
}: {
  variant?: "overlay" | "surface";
  compact?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const source = useSourceState() as ReturnType<typeof useSourceState> | null;
  const toast = useToast();
  if (!source) return null;

  const { activeSource, capabilities, sourceState, sourceStateStatus } = source;
  const canSwitchLines = capabilities.lines;
  const canSwitchSources =
    sourceStateStatus === "ready"
    && sourceState !== null
    && sourceState !== "unsupported"
    && sourceState.sources.length > 1;
  const browsableSourceId =
    activeSource && hasBrowsableSourceOrigin(activeSource.origins) ? activeSource.id : null;

  const btnClass = variant === "overlay"
    ? compact
      ? "hg-recovery-btn is-overlay is-compact pressable"
      : "hg-recovery-btn is-overlay pressable"
    : compact
      ? "hg-recovery-btn is-surface is-compact pressable"
      : "hg-recovery-btn is-surface pressable";

  return (
    <div
      role="group"
      aria-label={tr("shared.quickRecoveryActions")}
      data-error-recovery-actions
      className={`hg-recovery-actions flex flex-wrap items-center justify-center gap-2 ${className}`.trim()}
    >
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
      {browsableSourceId && (
        <Button
          type="button"
          disabled={disabled}
          className={btnClass}
          onClick={() => {
            void openSourceBrowser(browsableSourceId).catch((err) => {
              toast(formatUserError(err), "info");
            });
          }}
        >
          {tr("source.openBrowser")}
        </Button>
      )}
      <Button type="button" disabled={disabled} className={btnClass} onClick={openProxySettings}>
        {tr("app.proxySettings")}
      </Button>
    </div>
  );
}
