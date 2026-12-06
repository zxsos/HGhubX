import { api } from "../../shared/api/api";

export type AuthorItem = {
  id: number;
  name: string;
  followers: number;
  followersKnown?: boolean;
  avatar?: string;
};
export type AuthorDirectory = {
  items: AuthorItem[];
  total: number;
  supported: boolean;
  hasMore: boolean;
};

export const MAX_FOLLOWED_AUTHORS = 24;

const STORAGE_KEY = "hghubx_authors_cache_v2";
const DIRECTORY_PAGE_SIZE = 100;
const PAGE_CONCURRENCY = 4;

type DirectoryState = {
  key: string;
  items: AuthorItem[];
  total: number;
  supported: boolean;
  shown: number;
  nextPage: number;
  pages: number;
  exhausted: boolean;
  stream: boolean;
  requestSize: number;
};

const states = new Map<string, DirectoryState>();
const loads = new Map<string, Promise<AuthorDirectory>>();
const moreLoads = new Map<string, Promise<AuthorDirectory>>();
const listeners = new Set<(directory: AuthorDirectory, key: string) => void>();
let lastPublished: { key: string; directory: AuthorDirectory } | null = null;

const positiveId = (value: unknown) => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
};

const countValue = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/,/g, "");
  if (!text || !/^\d+(?:\.\d+)?$/.test(text)) return null;
  const base = Number(text);
  return Number.isFinite(base) && base >= 0 ? Math.floor(base) : null;
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" ? value as Record<string, unknown> : null;

export const asAuthor = (value: unknown): AuthorItem | null => {
  const item = asRecord(value);
  if (!item) return null;
  const counts = asRecord(item.counts);
  const id = positiveId(item.id ?? item.user_id);
  const name = [item.nickname, item.name, item.username]
    .find((candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0)
    ?.trim() ?? "";
  if (!id || !name) return null;
  const followers = countValue(
    item.followers ?? item.follower_count ?? item.followers_count ?? item.fans ?? item.fans_count
      ?? counts?.followers ?? counts?.follower_count ?? counts?.followers_count ?? counts?.fans,
  );
  return {
    id,
    name,
    avatar: typeof item.avatar === "string" ? item.avatar : undefined,
    followers: followers ?? 0,
    followersKnown: followers !== null,
  };
};

const merge = (items: AuthorItem[], incoming: AuthorItem[]) => {
  if (!incoming.length) return false;
  const positions = new Map(items.map((item, index) => [item.id, index]));
  let changed = false;
  for (const item of incoming) {
    const at = positions.get(item.id);
    if (at === undefined) {
      positions.set(item.id, items.length);
      items.push(item);
      changed = true;
      continue;
    }
    const previous = items[at];
    if (!previous
      || (item.followersKnown && !previous.followersKnown)
      || (item.followersKnown === previous.followersKnown && item.followers > previous.followers)) {
      items[at] = item;
      changed = true;
    }
  }
  return changed;
};

const sortAuthors = (items: AuthorItem[]) => {
  const known = items.filter(item => item.followersKnown).length;
  // Without follower data, keep the directory's own order: the API already sorted by followers.
  if (!known) return items;
  return items.slice().sort((a, b) => {
    if (a.followersKnown && b.followersKnown) {
      return b.followers - a.followers || a.name.localeCompare(b.name, "zh-CN");
    }
    if (a.followersKnown) return -1;
    if (b.followersKnown) return 1;
    return 0;
  });
};

const pageNumber = (value: unknown): number => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};

const pageCount = (pagination: Record<string, unknown> | null): number =>
  pageNumber(pagination?.pages ?? pagination?.total_pages ?? pagination?.page_count ?? pagination?.last_page);

type PageResult = {
  items: AuthorItem[];
  supported: boolean;
  pages: number;
  total: number;
  size: number;
};

const readPage = (value: unknown): PageResult => {
  const record = asRecord(value);
  const pagination = asRecord(record?.pagination);
  const rawItems = Array.isArray(record?.items) ? record.items : [];
  return {
    items: rawItems.map(asAuthor).filter((item): item is AuthorItem => !!item),
    supported: record?.supported !== false,
    pages: pageCount(pagination),
    total: pageNumber(pagination?.total),
    size: pageNumber(pagination?.size),
  };
};

const hasMore = (state: DirectoryState): boolean => {
  if (!state.supported) return false;
  if (state.shown < state.items.length) return true;
  return !state.exhausted;
};

const snapshot = (state: DirectoryState): AuthorDirectory => ({
  items: sortAuthors(state.items.slice(0, state.shown)),
  total: Math.max(state.total, state.items.length),
  supported: state.supported,
  hasMore: hasMore(state),
});

const publish = (state: DirectoryState) => {
  const directory = snapshot(state);
  lastPublished = { key: state.key, directory };
  listeners.forEach(listener => listener(directory, state.key));
};

const persist = (state: DirectoryState) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      key: state.key,
      items: state.items,
      total: state.total,
      supported: state.supported,
      shown: state.shown,
      nextPage: state.nextPage,
      pages: state.pages,
      exhausted: state.exhausted,
      stream: state.stream,
      requestSize: state.requestSize,
    }));
  } catch { /* Storage may be unavailable. */ }
};

const readStored = (key: string): DirectoryState | null => {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null") as
      { key?: unknown; items?: unknown; total?: unknown; supported?: unknown; shown?: unknown;
        nextPage?: unknown; pages?: unknown; exhausted?: unknown; stream?: unknown; requestSize?: unknown } | null;
    if (!stored || stored.key !== key || stored.supported !== true || !Array.isArray(stored.items)) return null;
    const items = stored.items.map(asAuthor).filter((item): item is AuthorItem => !!item);
    if (!items.length) return null;
    const total = Math.max(pageNumber(stored.total), items.length);
    const shown = Math.min(Math.max(pageNumber(stored.shown) || items.length, 1), items.length);
    return {
      key,
      items,
      total,
      supported: true,
      shown,
      nextPage: pageNumber(stored.nextPage) || 1,
      pages: pageNumber(stored.pages),
      exhausted: stored.exhausted === true,
      stream: stored.stream === true,
      requestSize: pageNumber(stored.requestSize) || DIRECTORY_PAGE_SIZE,
    };
  } catch {
    return null;
  }
};

const createState = (key: string): DirectoryState => ({
  key,
  items: [],
  total: 0,
  supported: true,
  shown: 0,
  nextPage: 1,
  pages: 0,
  exhausted: false,
  stream: false,
  requestSize: DIRECTORY_PAGE_SIZE,
});

/**
 * Pull pages until the requested number of unique authors is buffered or the
 * source is exhausted. `page`/`size` are client-page based, but a source may
 * return fewer than `size` items (for example twelve per site page); streaming
 * mode stitches those site pages together so no boundary items are skipped.
 */
async function pull(state: DirectoryState, target: number) {
  while (state.items.length < target && !state.exhausted && state.supported) {
    const batch: number[] = [];
    if (state.nextPage === 1) {
      // Probe the first page alone to learn whether the source honors `size`.
      batch.push(1);
    } else if (state.stream) {
      for (let offset = 0; offset < PAGE_CONCURRENCY; offset += 1) {
        const page = state.nextPage + offset;
        if (state.pages > 0 && page > state.pages) break;
        batch.push(page);
      }
    } else {
      batch.push(state.nextPage);
    }
    if (!batch.length) {
      state.exhausted = true;
      break;
    }

    const probing = state.nextPage === 1;
    const requestSize = probing ? DIRECTORY_PAGE_SIZE : state.requestSize;
    const responses = await Promise.all(
      batch.map(page => api.popularAuthors(page, requestSize)),
    );
    let received = 0;
    let firstPageSize = 0;
    let emptyPage = false;
    let unsupported = false;
    for (let index = 0; index < responses.length; index += 1) {
      const page = readPage(responses[index]);
      if (!page.supported) {
        unsupported = true;
        break;
      }
      if (page.pages > 0) state.pages = Math.max(state.pages, page.pages);
      if (page.total > 0) state.total = Math.max(state.total, page.total);
      if (probing && index === 0 && page.size > 0) firstPageSize = page.size;
      if (!page.items.length) emptyPage = true;
      received += page.items.length;
      merge(state.items, page.items);
    }
    if (unsupported) {
      state.supported = false;
      state.exhausted = true;
      break;
    }
    if (probing) {
      state.stream = received < DIRECTORY_PAGE_SIZE;
      if (state.stream && firstPageSize > 0) {
        state.requestSize = Math.min(DIRECTORY_PAGE_SIZE, firstPageSize);
      }
    }
    state.nextPage += batch.length;
    if (emptyPage || (state.pages > 0 && state.nextPage > state.pages)) {
      state.exhausted = true;
    }
    if (!received && !state.exhausted) state.exhausted = true;
  }
}

const loadFirst = async (state: DirectoryState): Promise<AuthorDirectory> => {
  await pull(state, DIRECTORY_PAGE_SIZE);
  state.shown = Math.min(state.items.length, DIRECTORY_PAGE_SIZE);
  return snapshot(state);
};

/**
 * Load the first directory batch once per source/line key. Subsequent batches
 * are fetched only when the caller asks for them, and every fetched author is
 * kept in memory and localStorage so going back does not restart at page one.
 */
export function loadAuthors(sourceKey: string, force = false): Promise<AuthorDirectory> {
  if (!force) {
    const existing = states.get(sourceKey);
    if (existing) return Promise.resolve(snapshot(existing));
    const stored = readStored(sourceKey);
    if (stored) {
      states.set(sourceKey, stored);
      lastPublished = { key: sourceKey, directory: snapshot(stored) };
      return Promise.resolve(snapshot(stored));
    }
  } else {
    states.delete(sourceKey);
    loads.delete(sourceKey);
    moreLoads.delete(sourceKey);
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* Storage may be unavailable. */ }
  }

  const running = loads.get(sourceKey);
  if (running) return running;

  const state = createState(sourceKey);
  states.set(sourceKey, state);
  const promise = loadFirst(state)
    .then((directory) => {
      if (states.get(sourceKey) !== state) return directory;
      persist(state);
      publish(state);
      return snapshot(state);
    })
    .catch((error) => {
      if (states.get(sourceKey) === state) states.delete(sourceKey);
      throw error;
    })
    .finally(() => { loads.delete(sourceKey); });
  loads.set(sourceKey, promise);
  return promise;
}

/** Fetch the next 100-author batch, leaving any remainder buffered for next time. */
export function loadMoreAuthors(sourceKey: string): Promise<AuthorDirectory> {
  const state = states.get(sourceKey);
  if (!state) return loadAuthors(sourceKey);
  if (!hasMore(state)) return Promise.resolve(snapshot(state));
  const running = moreLoads.get(sourceKey);
  if (running) return running;

  const promise = pull(state, state.shown + DIRECTORY_PAGE_SIZE)
    .then(() => {
      if (states.get(sourceKey) !== state) return snapshot(state);
      state.shown = Math.min(state.items.length, state.shown + DIRECTORY_PAGE_SIZE);
      persist(state);
      publish(state);
      return snapshot(state);
    })
    .finally(() => { moreLoads.delete(sourceKey); });
  moreLoads.set(sourceKey, promise);
  return promise;
}

export function subscribeAuthors(listener: (directory: AuthorDirectory, key: string) => void) {
  listeners.add(listener);
  if (lastPublished) listener(lastPublished.directory, lastPublished.key);
  return () => { listeners.delete(listener); };
}
