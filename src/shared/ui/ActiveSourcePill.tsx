import { Button } from "./ios/controls";
import { useStore } from "../model/store";
import { openSourceSwitcher } from "../model/quickOverlays";
import { IChevronDown, ILayers } from "./icons";
import { tr } from "../i18n";

export function ActiveSourcePill({
  variant = "pill",
  collapsed = false,
  onClick,
  className = "",
}: {
  variant?: "pill" | "sidebar";
  collapsed?: boolean;
  onClick?: () => void;
  className?: string;
}) {
  const store = useStore() as ReturnType<typeof useStore> | null;
  if (!store || store.sourceStateStatus !== "ready" || !store.activeSource) return null;

  const sourceName = store.activeSource.name;
  const label = tr("source.switchSourceCurrent", sourceName);
  const handleClick = onClick ?? openSourceSwitcher;

  if (variant === "sidebar") {
    return (
      <Button
        type="button"
        data-active-source-pill="sidebar"
        aria-label={label}
        aria-keyshortcuts="Control+Shift+S Meta+Shift+S"
        title={label}
        onClick={handleClick}
        className={`win-source-pill pressable ${collapsed ? "is-compact" : ""} ${className}`.trim()}
      >
        <span className="win-nav-symbol"><ILayers size={17} strokeWidth={1.7} /></span>
        <span className="win-nav-copy">{sourceName}</span>
        <IChevronDown size={14} className="win-source-chevron shrink-0" />
      </Button>
    );
  }

  return (
    <Button
      type="button"
      data-active-source-pill="header"
      aria-label={label}
      title={sourceName}
      onClick={handleClick}
      className={`ios-source-pill pressable ${className}`.trim()}
    >
      <ILayers size={14} strokeWidth={1.9} className="shrink-0 text-mut" />
      <span className="truncate">{sourceName}</span>
      <IChevronDown size={13} className="shrink-0 text-mut" />
    </Button>
  );
}
