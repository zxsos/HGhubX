/** Natural width/height ratio above which a cover inside a portrait frame switches to scaled `contain` + ambient blur. */
export const WIDE_COVER_ASPECT_THRESHOLD = 1.1;

const MAX_COVER_FIT_CACHE_ENTRIES = 600;
const wideCoverCache = new Map<string, boolean>();

export function isWideCoverDimensions(naturalWidth: number, naturalHeight: number): boolean {
  return (
    Number.isFinite(naturalWidth) &&
    Number.isFinite(naturalHeight) &&
    naturalWidth > 0 &&
    naturalHeight > 0 &&
    naturalWidth / naturalHeight > WIDE_COVER_ASPECT_THRESHOLD
  );
}

export function getCachedWideCover(url: string): boolean | undefined {
  return url ? wideCoverCache.get(url) : undefined;
}

export function recordCoverDimensions(url: string, naturalWidth: number, naturalHeight: number): boolean {
  const wide = isWideCoverDimensions(naturalWidth, naturalHeight);
  if (!url) return wide;
  if (wideCoverCache.has(url)) {
    wideCoverCache.delete(url);
  } else if (wideCoverCache.size >= MAX_COVER_FIT_CACHE_ENTRIES) {
    const oldest = wideCoverCache.keys().next().value;
    if (oldest !== undefined) wideCoverCache.delete(oldest);
  }
  wideCoverCache.set(url, wide);
  return wide;
}

export function clearCoverFitCache(): void {
  wideCoverCache.clear();
}

export function cssBackgroundUrl(url: string): string {
  const escaped = url.replace(/[\\"\n\r\f]/g, (char) => `\\${char.codePointAt(0)!.toString(16)} `);
  return `url("${escaped}")`;
}
