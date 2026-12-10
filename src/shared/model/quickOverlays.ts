import { useSyncExternalStore } from "react";

export type QuickOverlay = "line" | "proxy" | "source" | "siteAccess" | null;

export type SiteAccessOverlayContext = {
  sourceId: string | null;
  onResolved: (() => void) | null;
};

let activeOverlay: QuickOverlay = null;
let siteAccessContext: SiteAccessOverlayContext = { sourceId: null, onResolved: null };
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

function setQuickOverlay(next: QuickOverlay) {
  const clearSiteAccess =
    next !== "siteAccess" && (siteAccessContext.sourceId !== null || siteAccessContext.onResolved !== null);
  if (activeOverlay === next && !clearSiteAccess) return;
  activeOverlay = next;
  if (next !== "siteAccess") {
    siteAccessContext = { sourceId: null, onResolved: null };
  }
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): QuickOverlay {
  return activeOverlay;
}

function getSiteAccessSnapshot(): SiteAccessOverlayContext {
  return siteAccessContext;
}

export function getQuickOverlay(): QuickOverlay {
  return activeOverlay;
}

export function openLinePicker() {
  setQuickOverlay("line");
}

export function openProxySettings() {
  setQuickOverlay("proxy");
}

export function openSourceSwitcher() {
  setQuickOverlay("source");
}

export function openSiteAccess(sourceId?: string | null, onResolved?: () => void) {
  activeOverlay = "siteAccess";
  siteAccessContext = {
    sourceId: sourceId?.trim() || null,
    onResolved: onResolved ?? null,
  };
  emit();
}

export function notifySiteAccessResolved(sourceId?: string | null) {
  if (activeOverlay !== "siteAccess") return;
  const targetId = siteAccessContext.sourceId;
  const incomingId = sourceId?.trim() || null;
  if (targetId && incomingId && targetId !== incomingId) return;
  const callback = siteAccessContext.onResolved;
  activeOverlay = null;
  siteAccessContext = { sourceId: null, onResolved: null };
  emit();
  if (callback) {
    queueMicrotask(() => {
      try {
        callback();
      } catch {
        /* caller retry handler must not break overlay dismissal */
      }
    });
  }
}

export function toggleSourceSwitcher() {
  setQuickOverlay(activeOverlay === "source" ? null : "source");
}

export function closeQuickOverlay() {
  setQuickOverlay(null);
}

export function useQuickOverlay(): QuickOverlay {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useSiteAccessOverlay(): SiteAccessOverlayContext {
  return useSyncExternalStore(subscribe, getSiteAccessSnapshot, getSiteAccessSnapshot);
}
