import { api, isAndroid } from "../api/api";
import { tr } from "../i18n";

type AndroidSourceBrowserBridge = {
  openSourceBrowser?: (payloadJson: string) => boolean;
};

export function hasBrowsableSourceOrigin(origins: readonly string[] | null | undefined): boolean {
  if (!origins || origins.length === 0) return false;
  for (const raw of origins) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (lower.startsWith("https://") && !lower.startsWith("https://*.")) {
      return true;
    }
  }
  return false;
}

export async function openSourceBrowser(sourceId: string): Promise<void> {
  const labels = {
    back: tr("common.back"),
    reload: tr("common.refresh"),
    close: tr("common.close"),
  };
  const launch = await api.sourceOpenBrowser(sourceId, labels);
  if (launch.mode === "android_bridge") {
    const bridge = isAndroid
      ? (window as Window & { __HG_ANDROID__?: AndroidSourceBrowserBridge }).__HG_ANDROID__
      : undefined;
    if (bridge && typeof bridge.openSourceBrowser === "function") {
      const opened = bridge.openSourceBrowser(
        JSON.stringify({
          url: launch.url ?? "",
          title: launch.title ?? "",
          allowedOrigins: launch.allowedOrigins ?? [],
          labels,
        }),
      );
      if (opened) return;
    }
    if (launch.url) {
      await api.openUrl(launch.url);
    }
  }
}
