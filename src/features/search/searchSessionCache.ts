import type { CrossSearchScope, CrossSearchState, CrossSearchTarget } from "./useCrossSourceSearch";
import type { SearchResult } from "./useSearchResults";

export type SearchSessionSnapshot = {
  mode: "single" | "cross";
  scopeKey: string;
  q: string;
  submitted: string;
  tab: "video" | "post";
  searchScope: CrossSearchScope;
  resultSourceFilter: string;
  scrollTop: number;
  singleResult: SearchResult | null;
  crossState: CrossSearchState | null;
  crossTargets: CrossSearchTarget[];
};

let activeSnapshot: SearchSessionSnapshot | null = null;

export function writeSearchSessionSnapshot(snapshot: SearchSessionSnapshot): void {
  activeSnapshot = snapshot;
}

export function updateSearchSessionScrollTop(scrollTop: number): void {
  if (!activeSnapshot) return;
  activeSnapshot = { ...activeSnapshot, scrollTop };
}

export function readSearchSessionSnapshot(
  singleScopeKey: string,
  crossScopeKey: string,
): SearchSessionSnapshot | null {
  if (!activeSnapshot || !activeSnapshot.submitted) return null;
  if (activeSnapshot.mode === "cross") {
    return activeSnapshot.scopeKey === crossScopeKey ? activeSnapshot : null;
  }
  return activeSnapshot.scopeKey === singleScopeKey ? activeSnapshot : null;
}

export function clearSearchSessionSnapshot(): void {
  activeSnapshot = null;
}

if (typeof window !== "undefined") {
  window.addEventListener("hg:home-cache-clear", clearSearchSessionSnapshot);
}
