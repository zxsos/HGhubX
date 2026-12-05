import type { VideoCard } from "../api/types";
import type { MessageKey } from "../i18n";

/** Metric order for channel and tag video lists. */
export type VideoSortMetric = "default" | "like_count" | "collect_count" | "hot" | "score";
export type VideoSortDirection = "desc" | "asc";

export const VIDEO_SORT_METRICS = ["like_count", "collect_count", "hot", "score"] as const;

export function isVideoSortMetric(value: string): value is VideoSortMetric {
  return value === "default" || (VIDEO_SORT_METRICS as readonly string[]).includes(value);
}

export function videoSortLabel(metric: VideoSortMetric, tr: (key: MessageKey) => string): string {
  switch (metric) {
    case "like_count": return tr("shared.likes");
    case "collect_count": return tr("shared.collects");
    case "hot": return tr("shared.plays2");
    case "score": return tr("shared.rating");
    default: return tr("shared.default");
  }
}

/**
 * Stable sort by a public metric. `desc` is high-to-low, `asc` low-to-high.
 * Pages are fetched in source order first, so equal metrics keep that order.
 */
export function sortVideosByMetric(
  videos: VideoCard[],
  metric: VideoSortMetric,
  direction: VideoSortDirection = "desc",
): VideoCard[] {
  if (metric === "default") return videos;
  const key = metric;
  const ascending = direction === "asc";
  return videos
    .map((video, index) => ({ video, index }))
    .sort((a, b) => {
      const diff = (Number(a.video[key]) || 0) - (Number(b.video[key]) || 0);
      return (ascending ? diff : -diff) || a.index - b.index;
    })
    .map(item => item.video);
}
