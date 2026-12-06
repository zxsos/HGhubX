import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isHarmony } from "../api/api";
import { readStorage, STORAGE_KEYS } from "../storage/storage";

export type ResolvedTheme = "dark" | "light";

let nativeSystemTheme: ResolvedTheme | null = null;
let nativeInitialized = false;
let ownerCount = 0;
let lastSyncedBarTheme: ResolvedTheme | null = null;
const listeners = new Set<() => void>();

function normalizeTheme(value: unknown): ResolvedTheme | null {
  return value === "dark" || value === "light" ? value : null;
}

function readMatchMediaTheme(): ResolvedTheme {
  try {
    return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

/**
 * 解析当前系统深浅色：HarmonyOS 下因底层 ArkWeb 默认关闭 `darkMode`，优先采用原生
 * `OpenHarmonyApp::config().color_mode` / `WindowEvent::ThemeChanged` 上报值，
 * 尚未返回或非鸿蒙平台回退标准 `prefers-color-scheme` 媒体查询。
 */
export function resolveSystemTheme(): ResolvedTheme {
  if (nativeSystemTheme !== null) return nativeSystemTheme;
  return readMatchMediaTheme();
}

/**
 * 同步 HarmonyOS 原生状态栏/导航栏图标颜色与窗口底色。
 * 启动遮罩（`data-hg-launching`）覆盖期间保持 `#071218` + 白色系统栏图标，
 * 退场后再同步到实际生效主题；连续相同值去重，切回前台时重置去重并复核。
 */
export function syncNativeSystemBarTheme(theme: ResolvedTheme): void {
  if (!isHarmony || typeof document === "undefined") return;
  const root = document.documentElement;
  if (root.dataset.appEdition === "tv" || root.hasAttribute("data-hg-launching")) return;
  if (lastSyncedBarTheme === theme) return;
  lastSyncedBarTheme = theme;
  try {
    void invoke("set_system_bar_theme", { dark: theme === "dark" }).catch(() => {});
  } catch { /* ignore */ }
}

function applyPreStoreTheme(theme: ResolvedTheme): void {
  if (ownerCount > 0 || typeof document === "undefined") return;
  const root = document.documentElement;
  if (root.dataset.appEdition === "tv") return;
  const pref = readStorage(STORAGE_KEYS.theme);
  if (pref === "light" || pref === "dark") return;
  root.classList.toggle("theme-light", theme === "light");
  root.style.colorScheme = theme;
  root.dataset.theme = theme;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta && !root.hasAttribute("data-hg-launching")) {
    meta.content = theme === "light" ? "#eeece7" : "#121212";
  }
  syncNativeSystemBarTheme(theme);
}

function acceptNativeTheme(raw: unknown): boolean {
  const next = normalizeTheme(raw);
  if (next === null) return false;
  const changed = nativeSystemTheme !== next;
  nativeSystemTheme = next;
  if (changed) {
    listeners.forEach((fn) => fn());
    applyPreStoreTheme(next);
  } else if (ownerCount === 0) {
    applyPreStoreTheme(next);
  }
  return changed;
}

export function refreshNativeSystemTheme(): Promise<boolean> {
  if (!isHarmony) return Promise.resolve(false);
  try {
    return invoke<string | null>("system_theme")
      .then((value) => acceptNativeTheme(value))
      .catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

/**
 * 在应用入口初始化鸿蒙原生系统主题同步：拉取冷启动系统深浅色、订阅运行期
 * `hg:system-theme` 事件，并在切回前台时复核系统主题与原生系统栏图标色。
 */
export function initSystemTheme(): void {
  if (!isHarmony || nativeInitialized) return;
  nativeInitialized = true;
  void refreshNativeSystemTheme();
  try {
    void listen<string>("hg:system-theme", (event) => {
      acceptNativeTheme(event.payload);
    }).catch(() => {});
  } catch { /* ignore */ }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      lastSyncedBarTheme = null;
      void refreshNativeSystemTheme().then((changed) => {
        if ((changed && listeners.size > 0) || lastSyncedBarTheme !== null || typeof document === "undefined") return;
        const root = document.documentElement;
        if (root.dataset.appEdition === "tv" || root.hasAttribute("data-hg-launching")) return;
        syncNativeSystemBarTheme(root.classList.contains("theme-light") ? "light" : "dark");
      });
    });
  }
}

/** 标记 `AppProvider` 已接管文档主题，防止启动阶段兜底逻辑在用户手选主题后改写 DOM。 */
export function claimSystemThemeOwner(): () => void {
  ownerCount += 1;
  return () => {
    ownerCount = Math.max(0, ownerCount - 1);
  };
}

/** 订阅系统深浅色变化（合并标准 `matchMedia` 与鸿蒙原生 `hg:system-theme`）。 */
export function subscribeSystemTheme(listener: () => void): () => void {
  initSystemTheme();
  if (isHarmony) void refreshNativeSystemTheme();
  listeners.add(listener);
  let media: MediaQueryList | null = null;
  try {
    media = matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener?.("change", listener);
  } catch { /* ignore */ }
  return () => {
    listeners.delete(listener);
    media?.removeEventListener?.("change", listener);
  };
}
