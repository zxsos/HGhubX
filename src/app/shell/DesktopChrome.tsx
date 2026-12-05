import { Button } from "../../shared/ui/ios/controls";
import { useEffect, useId, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useStore, type Platform, type Tab } from "../../shared/model/store";
import { APP_VERSION, platform as envPlatform } from "../../shared/api/api";
import { Avatar } from "../../shared/ui/ui";
import { ActiveSourcePill } from "../../shared/ui/ActiveSourcePill";
import AppUpdateDot from "../../shared/ui/AppUpdateDot";
import {
  IClose, IGrid, IGridF, IHome, IHomeF, IMinus, IMoon, IRestore, ISearch, ISettings, ISidebar,
  ISquare, ISun, ITrophy, IUser, IUserF, Logo,
} from "../../shared/ui/icons";
import { tr, useLocale } from "../../shared/i18n";
import { useLongPress } from "../../shared/ui/hooks/useLongPress";
import ResizeHandles from "./ResizeHandles";
import "./desktop-chrome.css";

export { ResizeHandles };

const appWindow = () => getCurrentWindow();

function IHelpCircle({ size = 17, strokeWidth = 1.7 }: { size?: number; strokeWidth?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.6 9.5a2.6 2.6 0 0 1 5 .8c0 1.7-2.6 2.2-2.6 3.5" />
      <circle cx="12" cy="16.8" r="0.85" fill="currentColor" stroke="none" />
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
  platform?: Platform;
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
        <Logo size={24} />
        <span>HG<span className="win-wordmark-light">hub</span>X</span>
      </div>
      {leftTools}
      <div className="win-drag-region" data-tauri-drag-region />
      {rightTools}
      {/* macOS 用系统自带的红绿灯（titleBarStyle: Overlay），不画自绘按钮 */}
      {platform !== "macos" && (
        <div className="win-caption-buttons">
          <Button aria-label={tr("app.minimize")} title={tr("app.minimize")} onClick={() => appWindow().minimize().catch(() => {})}>
            <IMinus size={15} strokeWidth={1.5} />
          </Button>
          <Button aria-label={maxLabel} title={maxLabel} onClick={() => appWindow().toggleMaximize().catch(() => {})}>
            {maxed ? <IRestore size={14} strokeWidth={1.5} /> : <ISquare size={14} strokeWidth={1.5} />}
          </Button>
          <Button className="win-close" aria-label={tr("common.closeWindow")} title={tr("common.closeWindow")} onClick={() => appWindow().close().catch(() => {})}>
            <IClose size={16} strokeWidth={1.5} />
          </Button>
        </div>
      )}
    </header>
  );
}

export function DesktopTitleBar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const { theme, setTheme, setTab, platform, theater, setTheater, capabilities } = useStore();
  return (
    <DesktopWindowBar
      platform={platform}
      leftTools={
        <Button
          className="win-caption-tool"
          aria-label={collapsed || theater ? tr("app.expandSidebar") : tr("app.collapseSidebar")}
          aria-expanded={!collapsed && !theater}
          title={tr("common.toggleSidebar")}
          onClick={() => { if (theater) { setTheater(false); if (collapsed) onToggle(); } else onToggle(); }}
        >
          <ISidebar size={17} strokeWidth={1.7} />
        </Button>
      }
      rightTools={
        <>
          <Button
            className="win-caption-tool"
            aria-label={tr("common.keyboardShortcuts")}
            title={`${tr("common.keyboardShortcuts")} (?)`}
            onClick={() => window.dispatchEvent(new Event("hg:open-shortcuts"))}
          >
            <IHelpCircle size={17} strokeWidth={1.7} />
          </Button>
          <Button
            className="win-caption-tool"
            aria-label={tr("app.switchAppearance")}
            title={tr("app.switchAppearance")}
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          >
            {theme === "dark" ? <ISun size={17} strokeWidth={1.7} /> : <IMoon size={17} strokeWidth={1.7} />}
          </Button>
          {capabilities.search && theater && (
            <Button
              className="win-caption-tool"
              aria-label={tr("common.search")}
              title={`${tr("common.search")} (/)`}
              onClick={() => setTab("search")}
            >
              <ISearch size={17} strokeWidth={1.7} />
            </Button>
          )}
        </>
      }
    />
  );
}

export function DesktopRail({ collapsed, onOpenSourceSwitcher }: { collapsed: boolean; onOpenSourceSwitcher?: () => void }) {
  const updateDescription = useId();
  const { tab, setTab, user, openRootPage, platform, stack, capabilities, activeSource } = useStore();
  const homeLongPress = useLongPress({
    enabled: Boolean(onOpenSourceSwitcher),
    onLongPress: () => onOpenSourceSwitcher?.(),
    allowContextMenu: false,
    allowKeyboardMenu: true,
  });
  /* 从侧栏进入的栈页（排行榜 / 设置）接管高亮，否则「我的」会一直亮着，看起来不像独立页面 */
  const root = stack[0];
  const railPage: "ranks" | "settings" | null =
    root?.kind === "settings" ? "settings" : root?.kind === "ranks" ? "ranks" : null;
  const onTab = (key: Tab | "search") => !stack.length && tab === key;
  const onOriginTab = (key: Tab | "search") => stack.length > 0 && railPage === null && tab === key;
  const canCategory = capabilities.catalog.categories || capabilities.catalog.tags || capabilities.catalog.rankings || capabilities.catalog.authors || capabilities.posts || Boolean(activeSource?.catalog?.channels?.some((c) => (c.kind === "post" ? capabilities.posts : capabilities.catalog.categories)));
  const items: { key: Tab; label: string; Icon: typeof IHome; Filled: typeof IHomeF }[] = [
    ...(capabilities.home ? [{ key: "home" as const, label: tr("nav.home"), Icon: IHome, Filled: IHomeF }] : []),
    ...(canCategory ? [{ key: "category" as const, label: tr("nav.categories"), Icon: IGrid, Filled: IGridF }] : []),
  ];
  const profileSelected = onTab("profile");
  const profileAncestor = onOriginTab("profile");
  const accountTitle = capabilities.account
    ? (user?.nickname ? `${tr("nav.profile")} · ${user.nickname}` : tr("app.accountAndProfile"))
    : tr("account.localLibrary");
  return (
    <nav className={`win-sidebar ${collapsed ? "is-compact" : ""}`} aria-label={tr("app.mainNavigation")}>
      <div className="win-sidebar-inner">
        <ActiveSourcePill variant="sidebar" collapsed={collapsed} onClick={onOpenSourceSwitcher} />
        {capabilities.search && (
          <Button
            data-tab="search"
            className={`win-search-launch ${onTab("search") ? "is-selected" : onOriginTab("search") ? "is-ancestor" : ""}`}
            onClick={() => setTab("search")}
            aria-label={tr("common.search")}
            title={`${tr("common.search")} (/)`}
          >
            <span className="win-nav-symbol"><ISearch size={18} strokeWidth={1.7} /></span>
            <span className="win-nav-copy">{tr("common.search")}</span>
            <kbd className="win-nav-key">/</kbd>
          </Button>
        )}
        <div className="win-nav-items">
          {items.map(({ key, label, Icon, Filled }) => {
            const selected = onTab(key);
            const ancestor = onOriginTab(key);
            const isHome = key === "home";
            return (
              <Button key={key} data-tab={key} aria-label={label} title={label} aria-current={selected ? "page" : undefined}
                aria-keyshortcuts={isHome && onOpenSourceSwitcher ? "Shift+F10" : undefined}
                className={`win-nav-item ${selected ? "is-selected" : ancestor ? "is-ancestor" : ""}`}
                {...(isHome ? homeLongPress.bind : {})}
                onClick={(event) => {
                  if (isHome && homeLongPress.consumeSuppressedClick(event)) return;
                  if (selected && key === "home") {
                    window.dispatchEvent(new Event("hg:home-refresh"));
                    return;
                  }
                  setTab(key);
                }}>
                <span className="win-nav-symbol">{selected || ancestor ? <Filled size={20} /> : <Icon size={20} strokeWidth={1.7} />}</span>
                <span className="win-nav-copy">{label}</span>
              </Button>
            );
          })}
          {capabilities.catalog.rankings && (
            <Button aria-label={tr("app.rankings")} title={tr("app.rankings")} className={`win-nav-item ${railPage === "ranks" ? "is-selected" : ""}`}
              aria-current={railPage === "ranks" ? "page" : undefined}
              onClick={() => { if (railPage !== "ranks" || stack.length > 1) openRootPage({ kind: "ranks" }); }}>
              <span className="win-nav-symbol"><ITrophy size={21} strokeWidth={1.7} /></span>
              <span className="win-nav-copy">{tr("app.rankings")}</span>
            </Button>
          )}
          <Button aria-label={tr("nav.settings")} title={tr("nav.settings")} aria-describedby={updateDescription} className={`win-nav-item ${railPage === "settings" ? "is-selected" : ""}`}
            aria-current={railPage === "settings" ? "page" : undefined}
            onClick={() => { if (railPage !== "settings" || stack.length > 1) openRootPage({ kind: "settings" }); }}>
            <span className="win-nav-symbol relative"><ISettings size={21} strokeWidth={1.7} /><AppUpdateDot descriptionId={updateDescription} /></span>
            <span className="win-nav-copy">{tr("nav.settings")}</span>
          </Button>
        </div>
        <div className="win-sidebar-bottom">
          <Button
            data-tab="profile"
            aria-label={tr("nav.profile")}
            aria-current={profileSelected ? "page" : undefined}
            title={accountTitle}
            className={`win-account ${profileSelected ? "is-selected ring-1 ring-[var(--p-accent)]" : profileAncestor ? "is-ancestor" : ""}`}
            onClick={() => {
              if (profileSelected) {
                window.dispatchEvent(new Event("hg:profile-reset"));
                return;
              }
              setTab("profile");
            }}
          >
            <Avatar
              size={34}
              hue={220}
              name={user?.nickname}
              icon={user ? undefined : (profileSelected ? <IUserF size={17} /> : <IUser size={17} />)}
              ring={profileSelected}
            />
            <span className="win-account-copy">
              <strong>{capabilities.account ? (user?.nickname || tr("nav.profile")) : tr("account.localLibrary")}</strong>
              <small>{capabilities.account ? (user ? tr("nav.profile") : tr("account.signInToHghubx")) : tr("nav.profile")}</small>
            </span>
          </Button>
          <span className="win-sidebar-version">HGhubX for {platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows"} {APP_VERSION}</span>
        </div>
      </div>
    </nav>
  );
}
