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
  page: number;
  pages: number;
  hasPrev: boolean;
  hasNext: boolean;
};

export const MAX_FOLLOWED_AUTHORS = 24;

const DIRECTORY_PAGE_SIZE = 100;
const PAGE_CONCURRENCY = 4;
const STORAGE_KEY = "hghubx_authors_cache_v3";
const MAX_CACHED_SOURCE_PAGES = 40;

type DirectoryState = {
  key: string;
  supported: boolean;
  total: number;
  sourcePages: number;
  sourceSize: number;
  requestSize: number;
  probed: boolean;
  cache: Map<number, AuthorItem[]>;
  inflight: Map<number, Promise<void>>;
};

type PageResult = {
  items: AuthorItem[];
  supported: boolean;
  pages: number;
  total: number;
  size: number;
};

const states = new Map<string, DirectoryState>();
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

const pageNumber = (value: unknown): number => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};

const pageCount = (pagination: Record<string, unknown> | null): number =>
  pageNumber(pagination?.pages ?? pagination?.total_pages ?? pagination?.page_count ?? pagination?.last_page);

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

const dedupeAuthors = (items: AuthorItem[]) => {
  const seen = new Set<number>();
  const out: AuthorItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
};

const createState = (key: string): DirectoryState => ({
  key,
  supported: true,
  total: 0,
  sourcePages: 0,
  sourceSize: 0,
  requestSize: DIRECTORY_PAGE_SIZE,
  probed: false,
  cache: new Map(),
  inflight: new Map(),
});

const totalForState = (state: DirectoryState): number => {
  if (state.total > 0) return state.total;
  if (state.sourcePages > 0 && state.sourceSize > 0) return state.sourcePages * state.sourceSize;
  return 0;
};

const pagesForState = (state: DirectoryState): number => {
  const total = totalForState(state);
  return total > 0 ? Math.max(1, Math.ceil(total / DIRECTORY_PAGE_SIZE)) : 1;
};

const applyMeta = (state: DirectoryState, page: PageResult): boolean => {
  if (!page.supported) {
    state.supported = false;
    return false;
  }
  if (page.pages > 0) state.sourcePages = Math.max(state.sourcePages, page.pages);
  if (page.total > 0) state.total = Math.max(state.total, page.total);
  // Prefer the size declared by the source. A short first page is a safe
  // fallback for sources that return site-sized pages without declaring size.
  if (!state.sourceSize && page.size > 0) state.sourceSize = page.size;
  if (!state.sourceSize && page.items.length > 0) state.sourceSize = page.items.length;
  state.requestSize = state.sourceSize > 0
    ? Math.min(DIRECTORY_PAGE_SIZE, state.sourceSize)
    : DIRECTORY_PAGE_SIZE;
  return true;
};

const fetchSourcePage = (state: DirectoryState, page: number): Promise<void> => {
  if (state.cache.has(page)) return Promise.resolve();
  const running = state.inflight.get(page);
  if (running) return running;

  const promise = api.popularAuthors(page, state.requestSize)
    .then((response) => {
      const parsed = readPage(response);
      if (!applyMeta(state, parsed)) return;
      state.cache.set(page, parsed.items);
    })
    .finally(() => { state.inflight.delete(page); });
  state.inflight.set(page, promise);
  return promise;
};

const persist = (state: DirectoryState) => {
  try {
    const entries = [...state.cache.entries()];
    const kept = entries.length <= MAX_CACHED_SOURCE_PAGES
      ? entries
      : [entries[0], ...entries.slice(-(MAX_CACHED_SOURCE_PAGES - 1))];
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      key: state.key,
      supported: state.supported,
      total: state.total,
      sourcePages: state.sourcePages,
      sourceSize: state.sourceSize,
      requestSize: state.requestSize,
      pages: Object.fromEntries(kept),
    }));
  } catch { /* Storage may be unavailable. */ }
};

const readStored = (key: string): DirectoryState | null => {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null") as {
      key?: unknown; supported?: unknown; total?: unknown; sourcePages?: unknown;
      sourceSize?: unknown; requestSize?: unknown; pages?: unknown;
    } | null;
    if (!raw || raw.key !== key || raw.supported !== true || !raw.pages || typeof raw.pages !== "object") return null;
    const cache = new Map<number, AuthorItem[]>();
    for (const [rawPage, rawItems] of Object.entries(raw.pages as Record<string, unknown>)) {
      const page = pageNumber(rawPage);
      if (!page || !Array.isArray(rawItems)) continue;
      const items = rawItems.map(asAuthor).filter((item): item is AuthorItem => !!item);
      if (items.length) cache.set(page, items);
    }
    if (!cache.has(1)) return null;
    const state = createState(key);
    state.total = pageNumber(raw.total);
    state.sourcePages = pageNumber(raw.sourcePages);
    state.sourceSize = pageNumber(raw.sourceSize);
    state.requestSize = Math.min(DIRECTORY_PAGE_SIZE, pageNumber(raw.requestSize) || state.sourceSize || DIRECTORY_PAGE_SIZE);
    state.probed = true;
    state.cache = cache;
    return state;
  } catch {
    return null;
  }
};

const ensureProbed = async (state: DirectoryState): Promise<void> => {
  if (state.probed) return;
  state.probed = true;
  try {
    await fetchSourcePage(state, 1);
  } catch (error) {
    state.probed = false;
    throw error;
  }
};

const fetchRange = async (state: DirectoryState, first: number, last: number): Promise<void> => {
  const pages: number[] = [];
  for (let page = first; page <= last; page += 1) pages.push(page);
  for (let index = 0; index < pages.length; index += PAGE_CONCURRENCY) {
    await Promise.all(pages.slice(index, index + PAGE_CONCURRENCY).map(page => fetchSourcePage(state, page)));
    if (!state.supported) return;
  }
};

const snapshot = (state: DirectoryState, page: number, items: AuthorItem[]): AuthorDirectory => {
  const pages = pagesForState(state);
  const total = Math.max(totalForState(state), items.length);
  return {
    items,
    total,
    supported: state.supported,
    page,
    pages,
    hasPrev: page > 1,
    hasNext: page < pages,
  };
};

const loadPage = async (state: DirectoryState, requestedPage: number): Promise<AuthorDirectory> => {
  await ensureProbed(state);
  if (!state.supported) return snapshot(state, 1, []);

  const pages = pagesForState(state);
  const page = Math.min(Math.max(1, Math.floor(requestedPage) || 1), pages);
  const start = (page - 1) * DIRECTORY_PAGE_SIZE;
  const size = state.sourceSize;

  let first = page;
  let last = page;
  if (size > 0) {
    first = Math.floor(start / size) + 1;
    last = Math.ceil((start + DIRECTORY_PAGE_SIZE) / size);
    if (state.sourcePages > 0) last = Math.min(last, state.sourcePages);
    first = Math.max(1, Math.min(first, last));
  }

  await fetchRange(state, first, last);
  if (!state.supported) return snapshot(state, page, []);

  const chunks: AuthorItem[] = [];
  for (let sourcePage = first; sourcePage <= last; sourcePage += 1) {
    chunks.push(...(state.cache.get(sourcePage) ?? []));
  }
  const offset = size > 0 ? start - (first - 1) * size : 0;
  const items = dedupeAuthors(chunks).slice(Math.max(0, offset), Math.max(0, offset) + DIRECTORY_PAGE_SIZE);
  persist(state);
  return snapshot(state, page, items);
};

/** Load one UI page of at most one hundred authors. */
export function loadAuthorPage(sourceKey: string, page = 1, force = false): Promise<AuthorDirectory> {
  if (force) {
    states.delete(sourceKey);
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* Storage may be unavailable. */ }
  }
  let state = states.get(sourceKey);
  if (!state) {
    state = readStored(sourceKey) ?? createState(sourceKey);
    states.set(sourceKey, state);
  }
  return loadPage(state, page);
}

/** Load page one and publish it for the search landing page. */
export async function loadAuthors(sourceKey: string, force = false): Promise<AuthorDirectory> {
  const directory = await loadAuthorPage(sourceKey, 1, force);
  lastPublished = { key: sourceKey, directory };
  listeners.forEach(listener => listener(directory, sourceKey));
  return directory;
}

export function subscribeAuthors(listener: (directory: AuthorDirectory, key: string) => void) {
  listeners.add(listener);
  if (lastPublished) listener(lastPublished.directory, lastPublished.key);
  return () => { listeners.delete(listener); };
}
