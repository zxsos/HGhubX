// HGhubX 视频源 API v1：供 JavaScript 的 JSDoc 或 TypeScript 编辑器使用。
// 这是类型声明，不是运行时；打包入口仍是 QuickJS 可执行的 JavaScript。

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type HlsUnwrapEncoding = "flag-zlib" | "raw" | "zlib";

export type SourceNetworkMode = "http" | "browser";

export type SourceCoverAspect = "portrait" | "landscape" | "square" | "auto";

export interface HlsUnwrapConfig {
  /** 从 PNG 响应的自定义辅助 chunk 提取 HLS 播放列表或分片字节。 */
  kind: "png-chunk";
  /** 4 位 ASCII 字母且首字母小写的 PNG 辅助 chunk 类型名（如 `hlSd`）。 */
  chunk: string;
  /** chunk 载荷编码：`flag-zlib`（首字节 0x00 原文 / 0x01 zlib）、`raw` 或 `zlib`。 */
  encoding: HlsUnwrapEncoding;
}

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
    /** 业务 API 固定线路或受限子域通配符（https://*.example.com，至少两级域名）；最多 64 项。 */
    origins?: string[];
    /** 媒体/CDN 域名或受限子域通配符（https://*.example.com）；最多 64 项。 */
    mediaOrigins?: string[];
    /** 镜像发布页精确 HTTPS origin（不支持通配符）；最多 16 项。 */
    publishOrigins?: string[];
    /** 可选请求模式：默认 "http"；设为 "browser" 时常规 GET 文本类 host.fetch 自动经应用内隔离 WebView 取页（首次预热会话后同源走并发 window.fetch() 快路径，保留原始 JSON/HTML 与安全请求头，遇验证页自动升级全页协作）。 */
    mode?: SourceNetworkMode;
  };
  capabilities: SourceCapabilities;
  media?: {
    imageDecrypt?: { algorithm: "aes-128-cbc"; key: string; iv: string };
    /** 可选；仅在 HLS 播放列表或分片封装在 PNG 辅助 chunk 时声明。 */
    hlsUnwrap?: HlsUnwrapConfig;
    /** 可选封面比例提示：默认 "auto"（客户端按实际加载封面自动识别并缓存）；也可显式声明 "portrait"（3:4）、"landscape"（16:9）或 "square"（1:1）。 */
    coverAspect?: SourceCoverAspect;
  };
  /** List sort options for the channel sort menu (see `catalogSortDefaultKey`). */
  catalog?: { shortcuts?: CatalogShortcut[]; channels?: CatalogChannel[]; sorts?: CatalogSort[] };
  links?: { videoIdPathPattern?: string };
  account?: SourceAccountConfig;
}

export type AuthFieldType = "text" | "email" | "tel" | "password" | "code" | "captcha" | "turnstile";

export type AuthFieldAutoComplete =
  | "username"
  | "email"
  | "tel"
  | "current-password"
  | "new-password"
  | "one-time-code"
  | "nickname"
  | "off";

export interface SourceAuthField {
  /** 提交键名：1~40 位 ASCII，/^[a-zA-Z][a-zA-Z0-9_]*$/，表单内唯一，禁保留键。 */
  name: string;
  type: AuthFieldType;
  label: string;
  placeholder?: string;
  hint?: string;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  autoComplete?: AuthFieldAutoComplete;
  /** 仅 type="password"：声明为同表单内另一 password 字段的确认框。 */
  confirmOf?: string;
  /** 仅 type="code"：必填，指向同表单内目标 text/email/tel 字段名。 */
  targetField?: string;
  /** 仅 type="code" | "captcha"：可选业务用途标识（1~32 位 [a-zA-Z0-9_-]）。 */
  purpose?: string;
  /** 仅 type="code"：发送按钮文案（最多 24 字符）。 */
  sendLabel?: string;
  /** 仅 type="code"：默认冷却秒数（10~600，默认 60）。 */
  cooldownSecs?: number;
  /** 仅 type="turnstile"（预留）：上游站点 Turnstile siteKey。 */
  siteKey?: string;
  /** 仅 type="turnstile"（预留）：可选 Turnstile action。 */
  action?: string;
}

export interface SourceAuthFormConfig {
  /** 是否启用该模式；仅 register 允许设为 false（login 不可关闭）。 */
  enabled?: boolean;
  /** 表单字段定义（启用时 1~12 项；省略时使用默认表单）。 */
  fields?: SourceAuthField[];
  submitLabel?: string;
  notice?: string;
}

export interface SourceAccountFeatures {
  /** 是否支持云端收藏同步与 collect 写接口；默认 true。 */
  favorites?: boolean;
  /** 是否支持云端观看历史读写删；默认 true。 */
  history?: boolean;
  /** 是否支持关注列表与关注作者；默认 true。 */
  following?: boolean;
  /** 是否支持「我的主页」（user / userStats / userVideos）；默认 true。 */
  profile?: boolean;
}

export interface SourceAccountConfig {
  login?: SourceAuthFormConfig;
  register?: SourceAuthFormConfig;
  features?: SourceAccountFeatures;
}

export interface SourceCapabilities {
  home?: boolean;
  search: true;
  catalog?: { categories?: boolean; topics?: boolean; tags?: boolean; rankings?: boolean; authors?: boolean };
  detail: { episodes: true; related?: boolean; comments?: boolean };
  /** 声明任意 network origin 的包至少要支持 hls、mp4 之一；subtitles 为保留字段，当前暂未启用。 */
  playback?: { hls?: boolean; mp4?: boolean; subtitles?: boolean };
  posts?: boolean;
  account?: boolean;
  lines?: boolean;
}

export type CatalogSort = string | { key: string; name: string; default?: boolean };
/** 客户端内置识别的 8 个图标名，未命中时回退为 "film"。 */
export type CatalogIcon = "clock" | "star" | "spark" | "award" | "flame" | "film" | "layers" | "trophy" | (string & {});
export interface CatalogShortcut {
  id: string;
  label: string;
  icon?: CatalogIcon;
  sorts?: CatalogSort[];
}
export interface CatalogChannel extends CatalogShortcut {
  /** "post" 表示图文频道（受 capabilities.posts 控制），其余视为视频频道。 */
  kind?: "video" | "post" | (string & {});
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
  /** 仅向允许发送凭据的同源业务域附带的 Cookie（对象键值对或 "a=1; b=2" 串；null/空值删除同名项）；不会发送到 publishOrigins、一键检测或跨 origin 重定向目标。 */
  cookies?: Record<string, string | null> | string;
  body?: string;
  timeoutMs?: number;
  /** 默认 "follow"（最多 5 跳，同源重定向自动延续当次 Set-Cookie，跨 origin 剥离 Cookie 与 Authorization）；设为 "manual" 时直接返回 3xx 响应与本次 Set-Cookie。 */
  redirect?: "follow" | "manual";
  /** 默认 "text"；设为 "base64" 时返回原始字节的标准 Base64（bodyBase64），text 置空。 */
  responseType?: "text" | "base64";
}

export interface HostFetchResponse {
  ok: boolean;
  status: number;
  /** 通过宿主重定向检查后的最终地址。 */
  url: string;
  headers: Record<string, string>;
  /** 本次请求链路中同源业务域通过 Set-Cookie 下发/更新的 Cookie 映射（清除型 Set-Cookie 对应空字符串 ""）。 */
  cookies: Record<string, string>;
  /** 根据非空 cookies 拼装好的 "k=v; ..." 串，便于多 Cookie 站点直接回传或存入 SessionStore token。 */
  cookieHeader: string;
  text: string;
  /** 仅当请求 responseType="base64" 时提供。 */
  bodyBase64?: string;
}

export interface HostBrowserFetchRequest {
  url: string;
  headers?: Record<string, string>;
  /** 仅向允许发送凭据的同源业务域附带的 Cookie（对象键值对或 "a=1; b=2" 串）。 */
  cookies?: Record<string, string | null> | string;
  /** 后台静默加载超时毫秒数，默认 15000，夹紧至 5000~30000。 */
  timeoutMs?: number;
  /** 可选 CSS 选择器：页面加载后额外等待该元素出现（最多 256 字节）；传入时自动按 render=true 走完整页面渲染。 */
  waitForSelector?: string;
  /** 页面加载完成后额外等待渲染的毫秒数（夹紧至 0~5000）；大于 0 时自动按 render=true 走完整页面渲染。 */
  waitMs?: number;
  /** 是否强制走完整页面导航与 DOM 渲染；默认 false（会话预热后同源请求优先走隔离 WebView 内并发 window.fetch() 快路径以保留原始 JSON/HTML 与安全请求头；传 waitForSelector 或 waitMs > 0 时自动视为 true）。 */
  render?: boolean;
  /** 遇到人机验证等交互页时是否允许弹出隔离 WebView 由用户完成验证；默认 true（source_test / 线路探测与 Android TV 下强制 false；Android TV 仍支持后台静默取页）。 */
  interactive?: boolean;
}

export interface HostInfo {
  readonly sourceId: string;
  readonly name: string;
  readonly version: string;
  readonly baseUrl: string;
  readonly origins: readonly string[];
  readonly mediaOrigins: readonly string[];
  readonly publishOrigins: readonly string[];
  readonly networkMode: SourceNetworkMode;
  readonly limits: { maxHtmlBytes: number; maxResponseBytes: number; timeoutMs: number };
}

export interface SourceHost {
  readonly info: HostInfo;
  readonly auth: { readonly token: string | null };
  /** 同步；timeoutMs 默认 10000 且转秒后夹紧至 2~20 秒；body 仅 POST/PUT/DELETE 发送；HTTP 非 2xx 仍返回响应，网络或策略错误会抛出。 */
  fetch(input: HostFetchRequest): HostFetchResponse;
  /** 同步；经应用内隔离 WebView 以 GET 方式获取白名单 HTTPS 响应与同源 Cookie（响应体上限 2 MiB UTF-8；默认在同源会话预热后优先走并发 window.fetch() 快路径保留原始 JSON/HTML，需 DOM 渲染时传 render: true 或 waitForSelector/waitMs）。 */
  browserFetch(input: HostBrowserFetchRequest): HostFetchResponse;
  htmlQuery(html: string, selector: string): { text: string; html: string; attrs: Record<string, string> }[];
  readonly crypto: {
    sha256Hex(text: string): string;
    /** len 会被夹紧至 1~256 字节，默认 16。 */
    randomBytes(len?: number): { b64: string; b64url: string };
    base64Encode(text: string): { b64: string; b64url: string };
    base64Decode(b64: string): string;
    /** 单次脚本执行最多创建 16 个临时密钥对。 */
    ecdhP256Create(): { handle: number; publicKeyB64Url: string; publicKeyB64: string };
    /** handle 为一次性消费（派生后立即销毁）；infos 限 1~8 项。 */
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
  /** 主封面加载失败时客户端按序尝试的备选 HTTPS 封面地址。 */
  cover_fallbacks?: string[];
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
  cover_fallbacks?: string[];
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
export interface SourcePlaybackHeaders {
  /** 仅接受合法 https:// 地址（无控制字符、认证信息或私网主机），由宿主媒体代理附带。 */
  Referer?: string;
  /** 仅接受单行可打印 ASCII（最多 256 字节），由宿主媒体代理附带。 */
  "User-Agent"?: string;
}
export interface SourcePlayback {
  id: SourceId | string;
  ep?: number | string;
  ep_num?: number | string;
  /** 视频时长（秒）；未知时建议返回 0。 */
  duration?: number;
  title: string;
  /** 可播放时必须有非空上游 HTTPS 地址（勿写本地协议前缀）；也可经 video_url_hevc 或 streams.main / streams.hevc 返回。 */
  video_url?: string;
  video_url_hevc?: string;
  streams?: { main?: string; hevc?: string; preview?: string };
  /** 可选流媒体请求头白名单（仅允许 Referer 与 User-Agent，其余头会被宿主静默丢弃）。 */
  headers?: SourcePlaybackHeaders;
}

export interface SourcePost {
  id: SourceId;
  title: string;
  desc?: string;
  content?: string;
  cover: string;
  cover_fallbacks?: string[];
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
  cover_fallbacks?: string[];
  tags: string[];
  score: number;
  cate_name: string;
  episode_count: number;
  is_finished: boolean;
  metric_label: string;
  metric_value: number;
  /** 前端排行榜排序与展示使用，建议提供完整四项数值。 */
  metrics?: { collect: number; comment: number; like: number; play: number };
}
export interface SourceTopic {
  id: SourceId;
  title: string;
  slug: string;
  cover: string;
  cover_fallbacks?: string[];
  intro?: string;
  video_count?: number;
}
export interface SourceTopicDetail { topic: SourceTopic; videos: SourcePage<SourceVideoCard>; related?: SourceTopic[] }
export interface SourceTag {
  id: SourceId;
  /** 标准版「全部标签」点击与空标签探测均以 name 作为 tagVideos 的入参 tag。 */
  name: string;
  slug: string;
  cate_id?: number;
  cate_name?: string;
  hot_score?: number;
  is_hot?: boolean;
  sort?: number;
  trend?: number;
  /** 省略时，标准版「全部标签」页会并发调用 tagVideos(name, 1, 1) 探测是否有作品。 */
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
export interface SourceAuthSubmitInput {
  username: string;
  password: string;
  fields?: Record<string, string>;
  challenges?: Record<string, string>;
  [fieldName: string]: unknown;
}
export interface SourceAuthRegisterInput extends SourceAuthSubmitInput {
  email: string;
}
export interface SourceAuthSendCodeInput {
  mode: "login" | "register";
  field: string;
  target: string;
  purpose?: string;
  fields: Record<string, string>;
  challenges?: Record<string, string>;
}
export interface SourceAuthSendCodeResult {
  ok?: boolean;
  cooldownSecs?: number;
  message?: string;
}
export interface SourceAuthCaptchaInput {
  mode: "login" | "register";
  field: string;
  purpose?: string;
}
export interface SourceAuthCaptchaResult {
  challengeId?: string;
  /** 仅接受 data:image/(png|jpeg|jpg|webp|gif);base64,...（上限 256 KiB）。 */
  image: string;
  expiresInSecs?: number;
}

export interface SourceAccountHistory {
  id: SourceId;
  video_id: SourceId;
  target_type: "video";
  last_ep?: number;
  updated_at?: string;
}

export type SourceMethod<Input, Output> = (input: Input, runtime: SourceHost) => Output | Promise<Output>;
type NoInput = Record<string, never>;
type ById = { id: SourceId };
type ByEpisode = ById & { ep: number };
type CategoryRequest = SourcePageRequest & {
  cate: string;
  /** Channel sort/tab key from `channel.sorts`, or `null` when the channel declares no `sorts`. */
  sort?: string | null;
  /** Active list sort key from top-level `catalog.sorts` (omitted when undeclared or called from preview/TV). */
  order?: string | null;
  jsonOnly?: boolean;
};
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
  /** 标准版「全部标签」页传入的 tag 为 SourceTag.name（显示名），而非 id 或 slug。 */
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

  login?: SourceMethod<SourceAuthSubmitInput, SourceLoginResult>;
  register?: SourceMethod<SourceAuthRegisterInput, SourceLoginResult>;
  authSendCode?: SourceMethod<SourceAuthSendCodeInput, SourceAuthSendCodeResult>;
  authCaptcha?: SourceMethod<SourceAuthCaptchaInput, SourceAuthCaptchaResult>;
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
