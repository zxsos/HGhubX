import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/** An external JSON/hgsrc source file read by the native shell and waiting for UI import. */
export interface PendingSourceFile {
  id: string;
  name: string;
  input: string;
  error: string;
}

declare global {
  interface Window {
    __HG_SOURCE_IMPORT__?: {
      peek: () => string | null;
      ack: (id: string) => void;
    };
  }
}

function normalizePending(value: unknown): PendingSourceFile | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || item.id.length === 0) return null;
  if (typeof item.name !== "string" || typeof item.input !== "string" || typeof item.error !== "string") return null;
  return { id: item.id, name: item.name, input: item.input, error: item.error };
}

function samePending(a: PendingSourceFile | null, b: PendingSourceFile | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.name === b.name && a.input === b.input && a.error === b.error;
}

function hasAndroidBridge(): boolean {
  return typeof window !== "undefined" && typeof window.__HG_SOURCE_IMPORT__?.peek === "function";
}

function hasTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__;
  return typeof internals?.invoke === "function";
}

function readAndroidPending(): PendingSourceFile | null {
  try {
    const raw = window.__HG_SOURCE_IMPORT__?.peek();
    if (!raw) return null;
    return normalizePending(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Reads the native FIFO without consuming it. The native queue only removes an item after
 * `ack`, so a startup gate, reload, or Activity recreation cannot lose an incoming file.
 * Uses the synchronous `window.__HG_SOURCE_IMPORT__` bridge on Android and falls back to
 * Tauri IPC (`source_peek_file_import` / `source_ack_file_import`) on desktop and iOS.
 */
export function usePendingSourceFile(): [PendingSourceFile | null, (id: string) => void] {
  const [pending, setPending] = useState<PendingSourceFile | null>(null);
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const ackInFlightRef = useRef(0);
  const refreshQueuedRef = useRef(false);
  const ackedIdsRef = useRef<Set<string>>(new Set());

  const refresh = useCallback(() => {
    if (hasAndroidBridge()) {
      const next = readAndroidPending();
      setPending((cur) => (samePending(cur, next) ? cur : next));
      return;
    }
    if (!hasTauriRuntime()) return;
    if (ackInFlightRef.current > 0) {
      refreshQueuedRef.current = true;
      return;
    }
    const seq = ++epochRef.current;
    try {
      void invoke<unknown>("source_peek_file_import")
        .then((raw) => {
          if (!mountedRef.current || seq !== epochRef.current) return;
          const next = normalizePending(raw);
          if (next && ackedIdsRef.current.has(next.id)) return;
          setPending((cur) => (samePending(cur, next) ? cur : next));
        })
        .catch(() => { /* outside Tauri or during teardown */ });
    } catch { /* outside Tauri or during teardown */ }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const onVisible = () => { if (!document.hidden) refresh(); };
    const poll = window.setInterval(refresh, 3000);
    window.addEventListener("hg:source-file", refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    refresh();
    return () => {
      mountedRef.current = false;
      window.clearInterval(poll);
      window.removeEventListener("hg:source-file", refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const acknowledge = useCallback((id: string) => {
    if (hasAndroidBridge()) {
      try { window.__HG_SOURCE_IMPORT__?.ack(id); } catch { /* bridge may disappear during teardown */ }
      const next = readAndroidPending();
      setPending((cur) => (samePending(cur, next) ? cur : next));
      return;
    }
    if (ackedIdsRef.current.size >= 64) {
      const oldest = ackedIdsRef.current.values().next().value;
      if (oldest !== undefined) ackedIdsRef.current.delete(oldest);
    }
    ackedIdsRef.current.add(id);
    const ackEpoch = ++epochRef.current;
    // Clear synchronously so callers (e.g. DeepLinkImportPrompt) never re-open the same file
    // before the async IPC ack settles.
    setPending((cur) => (cur?.id === id ? null : cur));

    if (!hasTauriRuntime()) return;
    ackInFlightRef.current += 1;
    const finishAck = () => {
      ackInFlightRef.current = Math.max(0, ackInFlightRef.current - 1);
      if (ackInFlightRef.current === 0 && refreshQueuedRef.current && mountedRef.current) {
        refreshQueuedRef.current = false;
        refresh();
      }
    };
    try {
      void invoke<unknown>("source_ack_file_import", { id })
        .then((raw) => {
          finishAck();
          if (!mountedRef.current || ackEpoch !== epochRef.current) return;
          const next = normalizePending(raw);
          if (next && ackedIdsRef.current.has(next.id)) return;
          setPending((cur) => (samePending(cur, next) ? cur : next));
        })
        .catch(() => {
          finishAck();
        });
    } catch {
      finishAck();
    }
  }, [refresh]);

  return [pending, acknowledge];
}
