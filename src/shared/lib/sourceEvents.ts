import { bumpSourceChangeEpoch, type SourceStateSnapshot } from "../api/api";

export type SourceChangedDetail = {
  snapshot?: SourceStateSnapshot;
};

export function isSourceStateSnapshot(value: unknown): value is SourceStateSnapshot {
  return Boolean(value && typeof value === "object" && Array.isArray((value as SourceStateSnapshot).sources));
}

export function extractSourceChangedSnapshot(event: Event): SourceStateSnapshot | null {
  const detail = (event as CustomEvent<SourceChangedDetail | undefined>).detail;
  return detail && isSourceStateSnapshot(detail.snapshot) ? detail.snapshot : null;
}

/**
 * Notify listeners that the installed/active video source state changed.
 * Does NOT fire `hg:line-changed` (which is reserved for same-source line switches),
 * preventing premature Wave-1 requests against the previous source.
 */
export function notifySourceChanged(snapshot?: SourceStateSnapshot | null): void {
  bumpSourceChangeEpoch();
  const detail: SourceChangedDetail | undefined =
    snapshot && isSourceStateSnapshot(snapshot) ? { snapshot } : undefined;
  window.dispatchEvent(new CustomEvent("hg:source-changed", detail ? { detail } : undefined));
}
