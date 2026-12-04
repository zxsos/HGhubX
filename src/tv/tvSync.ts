import { api, type TvSyncEnvelope } from "../shared/api/api";
import { tr } from "../shared/i18n";
import { mergeContentPreferences } from "../shared/model/contentPreferences";
import { setAutoLine } from "../shared/network/autoLine";
import { mergeSyncedLibrary } from "./library";
import { setPlaybackPreferences } from "./preferences";

export async function applyTvSyncEnvelope(env: TvSyncEnvelope): Promise<string> {
  const { sync, source } = env;
  const parts: string[] = [];
  if (source) {
    parts.push(`${source.name} v${source.version}`);
  }

  const hasLib = Boolean(sync.favs?.length || sync.postFavs?.length || sync.history?.length);
  if (hasLib) {
    const lib = await mergeSyncedLibrary({
      favs: sync.favs,
      postFavs: sync.postFavs,
      history: sync.history,
    }, source?.id);
    if (lib.favs > 0) parts.push(tr("{0} 部收藏", lib.favs));
    if (lib.postFavs > 0) parts.push(tr("{0} 条帖子收藏", lib.postFavs));
    if (lib.history > 0) parts.push(tr("{0} 条记录", lib.history));
  }

  let prefsApplied = false;
  if (sync.contentPreferences) {
    mergeContentPreferences(sync.contentPreferences);
    prefsApplied = true;
  }
  if (typeof sync.preferHevc === "boolean") {
    try {
      setPlaybackPreferences({ quality: sync.preferHevc ? "hevc" : "main" });
      prefsApplied = true;
    } catch { /* keep playback responsive on storage failure */ }
  }
  if (typeof sync.autoLine === "boolean") {
    await setAutoLine(sync.autoLine).catch(() => {});
    if (!sync.autoLine && sync.lineBase) {
      await api.lineSet(sync.lineBase).catch(() => {});
    }
    prefsApplied = true;
  } else if (sync.lineBase) {
    await api.lineSet(sync.lineBase).catch(() => {});
    prefsApplied = true;
  }

  if (prefsApplied) parts.push(tr("偏好设置"));
  return parts.length ? tr("已同步：{0}", parts.join(" · ")) : tr("已接收同步");
}
