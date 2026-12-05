import { Button } from "./ios/controls";
import { useStore } from "../model/store";
import { openLinePicker, openProxySettings, openSourceSwitcher } from "../model/quickOverlays";
import { tr } from "../i18n";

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
  const store = useStore() as ReturnType<typeof useStore> | null;
  if (!store) return null;

  const { capabilities, sourceState, sourceStateStatus } = store;
  const canSwitchLines = capabilities.lines;
  const canSwitchSources =
    sourceStateStatus === "ready"
    && sourceState !== null
    && sourceState !== "unsupported"
    && sourceState.sources.length > 1;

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
      aria-label={tr("快捷恢复操作")}
      data-error-recovery-actions
      className={`hg-recovery-actions flex flex-wrap items-center justify-center gap-2 ${className}`.trim()}
    >
      {canSwitchLines && (
        <Button type="button" disabled={disabled} className={btnClass} onClick={openLinePicker}>
          {tr("切换线路")}
        </Button>
      )}
      {canSwitchSources && (
        <Button type="button" disabled={disabled} className={btnClass} onClick={openSourceSwitcher}>
          {tr("切换视频源")}
        </Button>
      )}
      <Button type="button" disabled={disabled} className={btnClass} onClick={openProxySettings}>
        {tr("代理设置")}
      </Button>
    </div>
  );
}
