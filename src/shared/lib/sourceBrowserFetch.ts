import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api, isAndroid, type BrowserFetchBridgeResult } from "../api/api";

type AndroidBrowserFetchBridge = {
  browserFetch?: (payloadJson: string) => boolean;
  clearBrowserFetch?: (sourceId: string) => void;
};

type AndroidBrowserFetchEvent = {
  requestId: string;
  token: string;
  sourceId: string;
  title: string;
  url: string;
  allowedOrigins: string[];
  cookies?: Record<string, string>;
  timeoutMs: number;
  waitForSelector?: string | null;
  waitMs?: number;
  interactive?: boolean;
};

type AndroidBrowserFetchClearEvent = {
  sourceId?: string | null;
};

type BrowserFetchCallbackWindow = Window & {
  __HG_ANDROID__?: AndroidBrowserFetchBridge;
  __HG_ANDROID_BFETCH_CB__?: (requestId: string, resultJson: string) => void;
};

const pendingTokens = new Map<string, string>();
let installed = false;

function failImmediately(requestId: string, token: string, error: string): void {
  void api
    .sourceBrowserFetchComplete(requestId, token, {
      ok: false,
      status: 0,
      url: "",
      html: "",
      cookies: {},
      oversized: false,
      error,
    })
    .catch(() => {});
}

export function installAndroidBrowserFetchBridge(): () => void {
  if (!isAndroid || typeof window === "undefined" || installed) {
    return () => {};
  }
  installed = true;
  const win = window as BrowserFetchCallbackWindow;
  let disposed = false;
  const unlisteners: UnlistenFn[] = [];

  win.__HG_ANDROID_BFETCH_CB__ = (requestId: string, resultJson: string) => {
    const token = pendingTokens.get(requestId);
    if (!token) return;
    pendingTokens.delete(requestId);
    let parsed: BrowserFetchBridgeResult;
    try {
      const raw = JSON.parse(resultJson) as Partial<BrowserFetchBridgeResult>;
      parsed = {
        ok: raw.ok === true,
        status: typeof raw.status === "number" ? raw.status : 0,
        url: typeof raw.url === "string" ? raw.url : "",
        html: typeof raw.html === "string" ? raw.html : "",
        cookies: raw.cookies && typeof raw.cookies === "object" ? raw.cookies : {},
        oversized: raw.oversized === true,
        error: typeof raw.error === "string" ? raw.error : undefined,
      };
    } catch {
      parsed = {
        ok: false,
        status: 0,
        url: "",
        html: "",
        cookies: {},
        oversized: false,
        error: "error.sourceBrowserFetchFailed",
      };
    }
    void api.sourceBrowserFetchComplete(requestId, token, parsed).catch(() => {});
  };

  void listen<AndroidBrowserFetchEvent>("hg:android-browser-fetch", (event) => {
    if (disposed) return;
    const payload = event.payload;
    if (!payload?.requestId || !payload?.token) return;
    const bridge = win.__HG_ANDROID__;
    if (!bridge || typeof bridge.browserFetch !== "function") {
      failImmediately(payload.requestId, payload.token, "error.sourceBrowserFetchUnavailable");
      return;
    }
    pendingTokens.set(payload.requestId, payload.token);
    try {
      const started = bridge.browserFetch(
        JSON.stringify({
          requestId: payload.requestId,
          sourceId: payload.sourceId,
          title: payload.title,
          url: payload.url,
          allowedOrigins: payload.allowedOrigins,
          cookies: payload.cookies ?? {},
          timeoutMs: payload.timeoutMs,
          waitForSelector: payload.waitForSelector ?? null,
          waitMs: payload.waitMs ?? 0,
          interactive: payload.interactive !== false,
        }),
      );
      if (!started) {
        pendingTokens.delete(payload.requestId);
        failImmediately(payload.requestId, payload.token, "error.sourceBrowserFetchUnavailable");
      }
    } catch {
      pendingTokens.delete(payload.requestId);
      failImmediately(payload.requestId, payload.token, "error.sourceBrowserFetchFailed");
    }
  }).then((unlisten) => {
    if (disposed) unlisten();
    else unlisteners.push(unlisten);
  }).catch(() => {});

  void listen<AndroidBrowserFetchClearEvent>("hg:android-browser-fetch-clear", (event) => {
    if (disposed) return;
    const bridge = win.__HG_ANDROID__;
    if (bridge && typeof bridge.clearBrowserFetch === "function") {
      try {
        bridge.clearBrowserFetch(event.payload?.sourceId ?? "");
      } catch {
        // Ignore bridge clear failure.
      }
    }
  }).then((unlisten) => {
    if (disposed) unlisten();
    else unlisteners.push(unlisten);
  }).catch(() => {});

  return () => {
    disposed = true;
    installed = false;
    pendingTokens.clear();
    if (win.__HG_ANDROID_BFETCH_CB__) {
      delete win.__HG_ANDROID_BFETCH_CB__;
    }
    while (unlisteners.length > 0) {
      unlisteners.pop()?.();
    }
  };
}
