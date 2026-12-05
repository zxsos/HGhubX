import { useCallback, useMemo, useRef, useState } from "react";
import { api } from "../../shared/api/api";
import type { Detail, Post } from "../../shared/api/types";
import { publishLoadedDetail } from "../../shared/model/favoriteDetailCache";
import { MAX_SECONDARY_CACHE, MAX_VIDEO_CACHE, setBoundedNumericRecord } from "./feedCache";

type Args = {
  videoIds: number[];
  mode: "home" | "context";
  kind: "video" | "post";
  accountScope: string;
  lineEpoch: number;
  originEpoch?: number;
  filtering: boolean;
  revision: number;
  blockReason: (tags: readonly string[] | undefined) => string | null;
  checked: Record<string, boolean>;
  tagErrors: Record<string, string>;
};

/**
 * Detail/post reads shared by the feed and its panels.
 *
 * The cache key includes account scope and line epoch so a response from a
 * previous login or line can never be published into the current one.
 */
export function useFeedDetails({
  videoIds, mode, kind, accountScope, lineEpoch, originEpoch = 0, filtering, revision,
  blockReason, checked, tagErrors,
}: Args) {
  const [details, setDetails] = useState<Record<number, Detail>>({});
  const detailsRef = useRef(details);
  detailsRef.current = details;
  const [posts, setPosts] = useState<Record<number, Post>>({});
  const postsRef = useRef(posts);
  postsRef.current = posts;
  // Lightweight per-key tags survive heavy Detail/Post eviction so effectiveVideoIds never shifts.
  const [tagsByKey, setTagsByKey] = useState<Record<string, readonly string[] | undefined>>({});
  const detailRequests = useRef(new Map<string, Promise<Detail>>());
  const cacheScope = `${accountScope}:${originEpoch}`;
  const prevScopeRef = useRef(cacheScope);
  if (prevScopeRef.current !== cacheScope) {
    prevScopeRef.current = cacheScope;
    detailsRef.current = {};
    postsRef.current = {};
    setDetails({});
    setPosts({});
    setTagsByKey({});
  }

  const requestDetail = useCallback((id: number) => {
    const key = `${accountScope}:${lineEpoch}:${id}`;
    let request = detailRequests.current.get(key);
    if (!request) {
      request = api.video(id).then((value) => {
        if (value) publishLoadedDetail(accountScope, lineEpoch, value);
        return value;
      }).finally(() => {
        if (detailRequests.current.get(key) === request) detailRequests.current.delete(key);
      });
      detailRequests.current.set(key, request);
      if (detailRequests.current.size > 12) {
        detailRequests.current.delete(detailRequests.current.keys().next().value!);
      }
    }
    return request;
  }, [accountScope, lineEpoch]);

  const effectiveVideoIds = useMemo(
    () => mode === "context" && filtering ? videoIds.filter(id => {
      const key = `${accountScope}:${lineEpoch}:${kind}:${id}`;
      const hasTags = key in tagsByKey;
      if (!checked[key] && !hasTags) return true;
      if (tagErrors[key]) return true;
      const tags = hasTags ? tagsByKey[key] : (kind === "post" ? posts[id]?.tags : details[id]?.tags);
      return !blockReason(tags);
    }) : videoIds,
    [mode, filtering, revision, videoIds, accountScope, lineEpoch, kind, checked, tagErrors, tagsByKey, posts, details, blockReason],
  );

  const putDetail = useCallback((id: number, value: Detail, pinned?: ReadonlySet<number>) => {
    const key = `${accountScope}:${lineEpoch}:video:${id}`;
    setDetails((previous) => {
      const next = setBoundedNumericRecord(previous, id, value, MAX_VIDEO_CACHE, pinned);
      detailsRef.current = next;
      return next;
    });
    setTagsByKey((previous) => ({ ...previous, [key]: value.tags }));
  }, [accountScope, lineEpoch]);

  const putPost = useCallback((id: number, value: Post, pinned?: ReadonlySet<number>) => {
    const key = `${accountScope}:${lineEpoch}:post:${id}`;
    setPosts((previous) => {
      const next = setBoundedNumericRecord(previous, id, value, MAX_SECONDARY_CACHE, pinned);
      postsRef.current = next;
      return next;
    });
    setTagsByKey((previous) => ({ ...previous, [key]: value.tags }));
  }, [accountScope, lineEpoch]);

  return {
    details,
    setDetails,
    putDetail,
    detailsRef,
    posts,
    setPosts,
    putPost,
    postsRef,
    tagsByKey,
    requestDetail,
    effectiveVideoIds,
  };
}
