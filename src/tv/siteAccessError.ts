import { useEffect, useRef } from "react";
import { classifyApiError, formatUserError, type ApiCallError } from "../shared/api/errorFormat";
import { N_, type MessageKey } from "../shared/i18n";
import { LAN_EVENTS, type SourceCookiesUpdatedEvent } from "../shared/lan/types";

export const TV_COOKIES_UPDATED_DOM_EVENT = LAN_EVENTS.sourceCookiesUpdated;

export type TvDisplayError = {
  message: string;
  needsSiteAccess: boolean;
};

const FALLBACK_SITE_ACCESS_RE =
  /\b(?:SRC_COOKIE_REQUIRED|SRC_SITE_VERIFY|SRC_SITE_ACCESS)\b|error\.sourceBrowserFetchInteractiveUnsupportedTv|error\.sourceSiteVerifyIncomplete/i;

export function isTvSiteAccessError(cause: unknown): boolean {
  if (!cause) return false;
  if (typeof cause === "object" && (cause as ApiCallError & { needsSiteAccess?: boolean }).needsSiteAccess) {
    return true;
  }
  const raw = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  if (raw && FALLBACK_SITE_ACCESS_RE.test(raw)) {
    return true;
  }
  const classified = classifyApiError(cause) as ReturnType<typeof classifyApiError> & {
    needsSiteAccess?: boolean;
  };
  return Boolean(classified.needsSiteAccess);
}

export function formatTvDisplayError(
  cause: unknown,
  fallbackKey: MessageKey = N_("common.failedToLoadPleaseRetry"),
): TvDisplayError {
  return {
    message: formatUserError(cause, fallbackKey),
    needsSiteAccess: isTvSiteAccessError(cause),
  };
}

/**
 * Listens for `hg:source-cookies-updated` forwarded by `TvProvider`.
 * When `enabled` (typically while this view has an active error) and new cookies arrive
 * for the active source, marks the event as handled (`preventDefault`) and retries automatically.
 */
export function useTvAutoRetryOnCookies({
  enabled,
  activeSourceId,
  onRetry,
}: {
  enabled: boolean;
  activeSourceId?: string | null;
  onRetry: () => void;
}): void {
  const ref = useRef({ enabled, activeSourceId, onRetry });
  ref.current = { enabled, activeSourceId, onRetry };

  useEffect(() => {
    const onCookiesUpdated = (event: Event) => {
      const cur = ref.current;
      if (!cur.enabled) return;
      const detail = (event as CustomEvent<SourceCookiesUpdatedEvent>).detail;
      if (!detail || detail.cookieCount <= 0) return;
      const incomingId = detail.sourceId?.trim() || "";
      if (incomingId && cur.activeSourceId && incomingId !== cur.activeSourceId) {
        return;
      }
      event.preventDefault();
      cur.onRetry();
    };
    window.addEventListener(TV_COOKIES_UPDATED_DOM_EVENT, onCookiesUpdated);
    return () => window.removeEventListener(TV_COOKIES_UPDATED_DOM_EVENT, onCookiesUpdated);
  }, []);
}
