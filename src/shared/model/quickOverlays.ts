import { useSyncExternalStore } from "react";

export type QuickOverlay = "line" | "proxy" | "source" | null;

let activeOverlay: QuickOverlay = null;
const listeners = new Set<() => void>();

function setQuickOverlay(next: QuickOverlay) {
  if (activeOverlay === next) return;
  activeOverlay = next;
  listeners.forEach((listener) => listener());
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

export function openLinePicker() {
  setQuickOverlay("line");
}

export function openProxySettings() {
  setQuickOverlay("proxy");
}

export function openSourceSwitcher() {
  setQuickOverlay("source");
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
