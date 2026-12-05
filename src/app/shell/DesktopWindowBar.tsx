import { useEffect, useId, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { platform as envPlatform } from "../../shared/api/api";
import { tr, useLocale } from "../../shared/i18n";
import ResizeHandles from "./ResizeHandles";

export { ResizeHandles };

export type DesktopWindowPlatform = typeof envPlatform;

const appWindow = () => getCurrentWindow();

function WindowLogo({ size = 24 }: { size?: number }) {
  const gradId = `logo-x-win-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden>
      <defs>
        <linearGradient id={gradId} x1="4" y1="0" x2="60" y2="64" gradientUnits="userSpaceOnUse">
          <stop stopColor="#06465b" />
          <stop offset="1" stopColor="#002837" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="17.455" fill={`url(#${gradId})`} />
      <rect x=".65" y=".65" width="62.7" height="62.7" rx="16.8" fill="none" stroke="#60cdff" strokeOpacity=".14" strokeWidth=".8" />
      <g transform="translate(-2.909091 -2.909091) scale(1.4545455)">
        <path d="M14 13v22M14 24h10M24 13v22" stroke="#60cdff" strokeWidth="4.4" strokeLinecap="round" fill="none" />
        <path d="M31 17.5c3.2 0 5.5 2.6 5.5 6.5S34.2 30.5 31 30.5" stroke="#60cdff" strokeWidth="4" strokeLinecap="round" fill="none" />
      </g>
      <path d="M40 27.2 46.3 31.9 40 36.6Z" fill="#b1f5dc" />
      <path d="M46.7 11.3 52.5 17.1M52.5 11.3 46.7 17.1" stroke="#b1f5dc" strokeWidth="2.9" strokeLinecap="round" />
    </svg>
  );
}

function CaptionIcon({ size, children }: { size: number; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {children}
    </svg>
  );
}

/** Store-independent desktop window bar (drag region + native caption buttons). */
export function DesktopWindowBar({
  platform = envPlatform,
  leftTools,
  rightTools,
  className = "",
}: {
  platform?: DesktopWindowPlatform;
  leftTools?: ReactNode;
  rightTools?: ReactNode;
  className?: string;
}) {
  useLocale();
  const [maxed, setMaxed] = useState(false);
  /* macOS 原生全屏：红绿灯被系统隐藏，标题栏左侧 84px 让位要收回（见 index.css） */
  const [nativeFs, setNativeFs] = useState(false);

  useEffect(() => {
    let disposed = false;
    let un: (() => void) | undefined;
    const sync = () => {
      if (disposed) return;
      appWindow().isMaximized().then((v) => { if (!disposed) setMaxed(v); }).catch(() => {});
      appWindow().isFullscreen().then((v) => { if (!disposed) setNativeFs(v); }).catch(() => {});
    };
    sync();
    appWindow().onResized(sync)
      .then((f: () => void) => { if (disposed) { try { f(); } catch { /* ignore */ } } else un = f; }).catch(() => {});
    return () => { disposed = true; try { un?.(); } catch { /* ignore */ } };
  }, []);

  const maxLabel = maxed ? tr("app.restore") : tr("app.maximize");
  return (
    <header
      className={`win-titlebar shrink-0 w-full ${nativeFs ? "is-native-fs" : ""} ${className}`.trim()}
      data-tauri-drag-region
      onDoubleClick={(e) => { if (!(e.target as HTMLElement).closest("button")) appWindow().toggleMaximize().catch(() => {}); }}
    >
      <div className="win-wordmark" data-tauri-drag-region>
        <WindowLogo size={24} />
        <span>HG<span className="win-wordmark-light">hub</span>X</span>
      </div>
      {leftTools}
      <div className="win-drag-region" data-tauri-drag-region />
      {rightTools}
      {/* macOS 用系统自带的红绿灯（titleBarStyle: Overlay），不画自绘按钮 */}
      {platform !== "macos" && (
        <div className="win-caption-buttons">
          <button type="button" data-ui="button" data-variant="ghost" className="ios-button ios-button-ghost"
            aria-label={tr("app.minimize")} title={tr("app.minimize")} onClick={() => appWindow().minimize().catch(() => {})}>
            <CaptionIcon size={15}><path d="M5 12h14" /></CaptionIcon>
          </button>
          <button type="button" data-ui="button" data-variant="ghost" className="ios-button ios-button-ghost"
            aria-label={maxLabel} title={maxLabel} onClick={() => appWindow().toggleMaximize().catch(() => {})}>
            {maxed ? (
              <CaptionIcon size={14}><rect x="4" y="8" width="12" height="12" rx="1.5" /><path d="M8 5V4h12v12h-1" /></CaptionIcon>
            ) : (
              <CaptionIcon size={14}><rect x="5.5" y="5.5" width="13" height="13" rx="1.5" /></CaptionIcon>
            )}
          </button>
          <button type="button" data-ui="button" data-variant="ghost" className="ios-button ios-button-ghost win-close"
            aria-label={tr("common.closeWindow")} title={tr("common.closeWindow")} onClick={() => appWindow().close().catch(() => {})}>
            <CaptionIcon size={16}><path d="m6 6 12 12" /><path d="M18 6 6 18" /></CaptionIcon>
          </button>
        </div>
      )}
    </header>
  );
}
