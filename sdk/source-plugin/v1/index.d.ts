// HGhubX 视频源 API v1：供 JavaScript 的 JSDoc 或 TypeScript 编辑器使用。
// 这是类型声明，不是运行时；打包入口仍是 QuickJS 可执行的 JavaScript。

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface SourceManifest {
  schemaVersion: 1;
  /** 发布后保留此 ID；同 ID 更新会继承源的本地状态。 */
  id: string;
  name: string;
  version: string;
  apiVersion: "1";
  description?: string;
  author?: string;
  runtime: { kind: "quickjs"; entry?: string };
  network?: {
    origins?: string[];
    mediaOrigins?: string[];
    publishOrigins?: string[];
  };
  capabilities: SourceCapabilities;
  media?: { imageDecrypt?: { algorithm: "aes-128-cbc"; key: string; iv: string } };
  catalog?: { shortcuts?: CatalogShortcut[]; channels?: CatalogChannel[] };
  links?: { videoIdPathPattern?: string };
}

export interface SourceCapabilities {
  home?: boolean;
  search: true;
  catalog?: { categories?: boolean; topics?: boolean; tags?: boolean; rankings?: boolean; authors?: boolean };
  detail: { episodes: true; related?: boolean; comments?: boolean };
  /** 声明任意 network origin 的包至少要支持 hls、mp4 之一。 */
  playback?: { hls?: boolean; mp4?: boolean; subtitles?: boolean };
  posts?: boolean;
  account?: boolean;
  lines?: boolean;
}

export type CatalogSort = string | { key: string; name: string; default?: boolean };
export interface CatalogShortcut {
  id: string;
  label: string;
  icon?: string;
  sorts?: CatalogSort[];
}
export interface CatalogChannel extends CatalogShortcut {
  kind?: string;
  preview?: { limit?: number; cate?: string; moreLabel?: string; moreCate?: string; moreName?: string; moreKind?: "channel" | "ranks" };
}

/** 开发目录的 manifest.json；打包器把 updateUrls 移到成品包顶层。 */
export interface AuthoringManifest extends SourceManifest {
  $schema?: string;
  updateUrls?: string[];
}

export interface SourcePackage {
  schemaVersion: 1;
  manifest: SourceManifest;
  code: string;
  updateUrls?: string[];
  signature?: { algorithm: "ed25519"; keyId?: string; publicKey?: string; sig: string };
}

export interface HostFetchRequest {
  url: string;
  method?: "GET" | "POST" | "HEAD" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface HostFetchResponse {
  ok: boolean;
  status: number;
  /** 通过宿主重定向检查后的最终地址。 */
  url: string;
  headers: Record<string, string>;
  text: string;
}

export interface HostInfo {
  readonly sourceId: string;
  readonly name: string;
  readonly version: string;
  readonly baseUrl: string;
  readonly origins: readonly string[];
  readonly mediaOrigins: readonly string[];
  readonly publishOrigins: readonly string[];
  readonly limits: { maxHtmlBytes: number; maxResponseBytes: number; timeoutMs: number };
}

export interface SourceHost {
  readonly info: HostInfo;
  readonly auth: { readonly token: string | null };
  /** 同步；HTTP 非 2xx 仍返回响应，网络或策略错误会抛出。 */
  fetch(input: HostFetchRequest): HostFetchResponse;
  htmlQuery(html: string, selector: string): { text: string; html: string; attrs: Record<string, string> }[];
  readonly crypto: {
    sha256Hex(text: string): string;
    randomBytes(len?: number): { b64: string; b64url: string };
    base64Encode(text: string): { b64: string; b64url: string };
    base64Decode(b64: string): string;
    ecdhP256Create(): { handle: number; publicKeyB64Url: string; publicKeyB64: string };
    ecdhP256Derive(handle: number, peerPubB64Url: string, saltB64Url: string, infos: string[]): string[];
    aes256GcmEncrypt(input: { keyB64: string; nonceB64: string; plaintextB64?: string; plaintextUtf8?: string; aadUtf8?: string }): {
      ciphertextB64: string; ciphertextB64Url: string;
    };
    aes256GcmDecrypt(input: { keyB64: string; nonceB64: string; ciphertextB64?: string; ciphertextB64Url?: string; aadUtf8?: string }): {
      plaintextB64: string; plaintextUtf8: string;
    };
    hmacSha256(input: { keyB64: string; dataB64?: string; dataUtf8?: string }): { b64: string; hex: string };
  };
  readonly storage: {
    get(key: string): string | null;
    /** null 删除键。单源最多 64 键；配额或写入失败会抛出。 */
    set(key: string, value?: string | null): void;
  };
}

declare global {
  /** 仅在 HGhubX QuickJS 环境中由宿主注入；Node.js 或浏览器没有此全局变量。 */
  const host: SourceHost;
}

/** 影片和帖子以源内稳定的正安全整数标识；历史、收藏等据此关联。 */
export type SourceId = number;
export interface SourcePageRequest { page: number; size: number }
export interface SourcePagination extends SourcePageRequest { pages: number; total: number }
export interface SourcePage<T> { items: T[]; pagination: SourcePagination }
export interface SourceItems<T> { items: T[] }

export interface SourceAuthor {
  id: SourceId;
  name: string;
  avatar?: string;
  followers?: number;
}
export interface SourceVideoCard {
  id: SourceId;
  title: string;
  cover: string;
  description?: string;
  tags: string[];
  score: number;
  episode_count: number;
  total_episodes: number;
  duration?: string;
  hot: number;
  like_count: number;
  collect_count: number;
  comment_count: number;
  is_finished: boolean;
  is_original: number;
  is_hot?: number | boolean;
  created_at?: string;
  last_ep_at?: number;
  new_at?: number;
  author?: SourceAuthor;
}
export interface SourceEpisode { ep_num: number; title: string; duration: number; status: number }
export interface SourceVideoDetail {
  id: SourceId;
  title: string;
  description: string;
  cover: string;
  tags: string[];
  tag_links?: { name: string; url: string }[];
  score: number;
  episode_count: number;
  total_episodes: number;
  episodes: SourceEpisode[];
  counts: { collect: number; comment: number; hot: number; like: number };
  comment_count?: number | string;
  author: SourceAuthor & { is_following?: boolean; following?: number; like_count?: number };
  interaction?: { collected: boolean; liked: boolean; liked_ep?: number };
  video_url?: string;
  video_url_hevc?: string;
  is_finished: boolean;
  is_original: number;
  video_type?: number;
  duration?: number;
  created_at?: string;
  updated_at?: string;
  last_ep_at?: number;
  tracking_episodes?: Record<string, { video_id?: string | number }>;
}
export interface SourcePlayback {
  id: SourceId | string;
  ep?: number | string;
  ep_num?: number | string;
  duration?: number;
  title: string;
  /** 可播放时必须有非空地址；也可经 video_url_hevc 或 streams.main / streams.hevc 返回。 */
  video_url?: string;
  video_url_hevc?: string;
  streams?: { main?: string; hevc?: string; preview?: string };
}

export interface SourcePost {
  id: SourceId;
  title: string;
  desc?: string;
  content?: string;
  cover: string;
  tags: string[];
  hot: number;
  video_url?: string;
  video_id?: SourceId;
  author?: Omit<SourceAuthor, "followers"> & { is_following?: boolean };
  counts?: { like: number; comment: number; collect: number; share?: number; hot?: number };
  comment_count?: number | string;
  created_at?: string | number;
  publish_time?: string | number;
  published_at?: string | number;
  updated_at?: string | number;
  time?: string | number;
}
export interface SourceSearchRequest extends SourcePageRequest {
  q: string;
  /** 省略或为 null 时搜索视频。 */
  kind?: "video" | "post" | null;
}
export interface SourceSearchResult<T> extends SourcePage<T> { keyword: string }

export interface SourceRankItem {
  rank: number;
  video_id: SourceId;
  title: string;
  cover: string;
  tags: string[];
  score: number;
  cate_name: string;
  episode_count: number;
  is_finished: boolean;
  metric_label: string;
  metric_value: number;
  metrics?: { collect: number; comment: number; like: number; play: number };
}
export interface SourceTopic {
  id: SourceId;
  title: string;
  slug: string;
  cover: string;
  intro?: string;
  video_count?: number;
}
export interface SourceTopicDetail { topic: SourceTopic; videos: SourcePage<SourceVideoCard>; related?: SourceTopic[] }
export interface SourceTag {
  id: SourceId;
  name: string;
  slug: string;
  cate_id?: number;
  cate_name?: string;
  hot_score?: number;
  is_hot?: boolean;
  sort?: number;
  trend?: number;
  video_count?: number;
}
export interface SourceTagGroup { code?: string; id?: SourceId; name: string; sort?: number; tags: SourceTag[] }
export interface SourcePostCategory { id: SourceId; name: string; route: string; intro?: string; sort?: number }
export interface SourceComment {
  id: SourceId;
  user_id: SourceId;
  nickname: string;
  avatar: string;
  avatar_color: string;
  text: string;
  time: string;
  created_at?: string;
  like_count: number;
  liked: boolean;
  reply_count: number;
  reply_id: number;
  reply_list?: SourceComment[];
  is_pinned?: boolean;
  ip_region?: string;
}
export interface SourceCommentPage extends SourcePage<SourceComment> {
  ep: number;
  revision?: string;
  reset?: boolean;
}

export interface SourceUser {
  id: SourceId;
  username?: string;
  nickname?: string;
  avatar?: string;
  avatar_color?: string;
  sign?: string;
  desc?: string;
  user_type?: string;
  counts?: Record<string, number>;
}
/** 作者目录也接受 name / user_id 作为展示名、ID 的兼容字段。 */
export type SourceDirectoryAuthor = Omit<SourceUser, "id"> & (
  { id: SourceId; user_id?: SourceId } | { id?: SourceId; user_id: SourceId }
) & { name?: string; followers?: number };

export interface SourceAccountInteractions {
  like_video_ids?: SourceId[];
  favorite_video_ids?: SourceId[];
  follow_user_ids?: SourceId[];
  like_video_episodes?: { video_id: SourceId; ep: number }[];
  like_post_ids?: SourceId[];
  favorite_post_ids?: SourceId[];
}
export type SourceAccountUser = SourceUser & { interactions?: SourceAccountInteractions };
export type SourceAccountSnapshot = SourceAccountUser | { user: SourceAccountUser; interactions?: SourceAccountInteractions };
export type SourceLoginResult = SourceAccountSnapshot & { token: string };
export interface SourceAccountHistory {
  id: SourceId;
  video_id: SourceId;
  target_type: "video";
  last_ep?: number;
  updated_at?: string;
}

export type SourceMethod<Input, Output> = (input: Input, runtime: SourceHost) => Output;
type NoInput = Record<string, never>;
type ById = { id: SourceId };
type ByEpisode = ById & { ep: number };
type CategoryRequest = SourcePageRequest & { cate: string; sort?: string | null; jsonOnly?: boolean };
type WriteResult = JsonValue | void;

/** 赋给 module.exports；在同一进程的不同调用之间不要依赖 JS 全局变量。 */
export interface SourcePlugin {
  init?: SourceMethod<NoInput, WriteResult>;
  home?: SourceMethod<SourcePageRequest, SourcePage<SourceVideoCard>>;
  search: SourceMethod<SourceSearchRequest, SourceSearchResult<SourceVideoCard> | SourceSearchResult<SourcePost>>;
  detail: SourceMethod<ById, SourceVideoDetail>;
  playback?: SourceMethod<ByEpisode, SourcePlayback>;

  category?: SourceMethod<CategoryRequest, SourcePage<SourceVideoCard>>;
  originalVideos?: SourceMethod<CategoryRequest, SourcePage<SourceVideoCard>>;
  topics?: SourceMethod<NoInput, SourceItems<SourceTopic>>;
  topic?: SourceMethod<SourcePageRequest & { slug: string }, SourceTopicDetail>;
  tags?: SourceMethod<NoInput, { categories: SourceTagGroup[] }>;
  hotTags?: SourceMethod<NoInput, SourceItems<{ name: string; slug: string }>>;
  tagVideos?: SourceMethod<SourcePageRequest & { tag: string; sort?: string | null }, SourcePage<SourceVideoCard>>;
  rank?: SourceMethod<{ kind: "hot" | "recommend" | "potential" }, SourceItems<SourceRankItem> & { type: string }>;
  searchHot?: SourceMethod<NoInput, SourceItems<{ video_id: SourceId; title: string; plays: string }>>;
  related?: SourceMethod<ById, SourceItems<SourceVideoCard>>;

  comments?: SourceMethod<ByEpisode & SourcePageRequest, SourceCommentPage>;
  commentSend?: SourceMethod<ByEpisode & { text: string; replyId?: SourceId | null }, WriteResult>;
  posts?: SourceMethod<SourcePageRequest & { sort?: string | null }, SourcePage<SourcePost>>;
  post?: SourceMethod<ById, SourcePost>;
  postPlayback?: SourceMethod<ById, { mode?: number; videos?: { index: number; url: string }[] }>;
  postCategories?: SourceMethod<NoInput, SourceItems<SourcePostCategory>>;
  postCategory?: SourceMethod<SourcePageRequest & { route: string; sort?: string | null }, SourcePage<SourcePost>>;
  postTag?: SourceMethod<SourcePageRequest & { tag: string }, SourcePage<SourcePost>>;
  postComments?: SourceMethod<ById & SourcePageRequest, Omit<SourceCommentPage, "ep"> & { ep?: number }>;

  popularAuthors?: SourceMethod<SourcePageRequest, SourceItems<SourceDirectoryAuthor> & { pagination?: SourcePagination; supported?: boolean }>;
  user?: SourceMethod<ById, SourceUser>;
  userStats?: SourceMethod<ById, { user_id: SourceId; like_count: number; following: number; followers: number; video_count: number; post_count: number }>;
  userVideos?: SourceMethod<ById & SourcePageRequest, SourcePage<SourceVideoCard>>;
  following?: SourceMethod<SourcePageRequest, SourcePage<SourceVideoCard>>;

  login?: SourceMethod<{ username: string; password: string }, SourceLoginResult>;
  register?: SourceMethod<{ username: string; password: string; email: string }, SourceLoginResult>;
  me?: SourceMethod<NoInput, SourceAccountSnapshot>;
  logout?: SourceMethod<NoInput, WriteResult>;
  accountHistory?: SourceMethod<SourcePageRequest, SourcePage<SourceAccountHistory>>;
  accountHistoryRecord?: SourceMethod<{ videoId: SourceId; ep: number }, WriteResult>;
  accountHistoryDelete?: SourceMethod<{ ids: SourceId[] }, WriteResult>;
  like?: SourceMethod<ByEpisode & { on: boolean }, WriteResult>;
  collect?: SourceMethod<ById & { on: boolean }, WriteResult>;
  follow?: SourceMethod<{ uid: SourceId; on: boolean }, WriteResult>;
  postLike?: SourceMethod<ById & { on: boolean }, WriteResult>;
  postCollect?: SourceMethod<ById & { on: boolean }, WriteResult>;

  discoverMirrors?: SourceMethod<NoInput, SourceItems<{ url: string; name?: string }> & { source?: string; script?: string; errors?: JsonValue }>;
  probeLine?: SourceMethod<{ baseUrl: string }, { ok: boolean } | SourcePage<Pick<SourceVideoCard, "id" | "title">>>;
}
