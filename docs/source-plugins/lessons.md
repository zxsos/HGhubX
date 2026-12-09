# 视频源制作与抓取教训

[插件开发入口](README.md) · [开发流程与验收清单](checklist.md) · [插件方法参考](methods.md) · [包格式与宿主接口](host.md)

本文件专门记录制作、抓取、解析与验收 HGhubX v1 视频源时已经踩过、以后必须提前核对的通用教训（主仓库客户端与宿主回归仍记在 [`docs/lessons.md`](../lessons.md)）。

> [!IMPORTANT]
> **致所有 AI 与插件作者（读写铁律）**
> 1. **抓取与写源前先看本表**：无论是新做源、优化旧源还是排障，动手写选择器、分页、详情或播放逻辑前，先快速对照本表规避高频坑。
> 2. **踩到新坑后必须追加记录**：只要在探站、解析、翻页、媒体播放或验收中遇到未覆盖的共性问题，解决后须按文末格式在本表末尾追加一行，让后续任务直接受益。
> 3. **严格脱敏、遵守壳净度**：本文件位于 HGhubX 主仓库内，**严禁写入具体第三方站点名、品牌名、真实域名或具体影片标题**；统一使用抽象站点形态描述（如「SSR 轮播+卡片站」「响应式 `srcset` 站」「付费分集站」），追加后运行 `node scripts/check-shell-purity.mjs` 与 `node scripts/check-doc-links.mjs` 复核。

| 日期 | 主题 | 症状 | 根因 | 规则（抓取/解析必查） | 验证或对应工具 |
| --- | --- | --- | --- | --- | --- |
| 2026-12-10 | SSR 全页裸抓 `<a>` 导致首页白图假标题 | 首页列表前十余条封面为空、标题退化成随机后缀（如「短剧 xxxxxx」）或角标字样（「更新」），且热度、集数、简介与标签全为默认空值 | 未锁定正文列表与卡片容器，直接对整页执行 `a[href*='/details/']`；顶部轮播区的隐藏覆盖锚点（`aria-hidden="true"`）排在真实卡片前面，先被兜底成空封面假标题，随后 `dedupeById` 又把后面的真实卡片去重丢弃 | SSR 列表必须先锁定主列表容器（如 `section.content-list`）再遍历独立卡片容器（如 `article` 卡片节点），从卡片内分别提取标题、图片、简介、标签、热度与集数；严禁抓全页裸 `<a>` 链接 | [`checklist.md`](checklist.md#配方-2ssr-html-网页解析hosthtmlquery)、[`scripts/verify-source.mjs`](../../scripts/verify-source.mjs) |
| 2026-12-10 | 搜索翻页拼错路径导致第 2 页死循环 | 搜索第 2 页返回内容与第 1 页完全重复（100% 重叠），或无限翻页 | 凭猜测把分页拼成 `?keyword=...&page=2`，而上游搜索分页实际采用路径式 `/search/page/2/?keyword=...`（忽略 `page` 查询参数） | 分页路径必须以实测页面分页器中的真实 `href` 为准，绝不凭经验硬猜 `?page=` 或 `/page/`；自测时除验证首页第 2 页外，也须核对搜索第 2 页与第 1 页无重叠 | [`scripts/probe-site.mjs`](../../scripts/probe-site.mjs)、[`checklist.md`](checklist.md#参考-c常见验收报错排障表) |
| 2026-12-10 | 搜索未限定结果容器或客户端子串过滤误杀 | 乱码词搜索吐出底部「猜你喜欢」推荐卡；或反过来，按标题子串做客户端过滤后，搜标签词/多词组合时服务端明明有 20+ 条结果却被砍剩 0–1 条 | 未将解析范围限定在搜索结果主容器（如结果区 `<section>`），把页脚推荐区也抓进来；或列表卡没抓简介/标签却直接做 `title.indexOf(q)` 过滤，误杀通过标签、简介、演员或别名命中的结果 | `search()` 必须先锁定搜索结果主容器，排除底部猜你喜欢/热榜区；仅当实测上游对乱码词仍往结果区吐兜底热榜时再做本地过滤，且过滤文本应覆盖标题、简介与标签而非仅标题 | [`checklist.md`](checklist.md#参考-a能力声明与导出方法-11-对照表)、[`scripts/verify-source.mjs`](../../scripts/verify-source.mjs) |
| 2026-12-10 | 详情页整页正则误判连载剧已完结 | 明明还在更新的连载剧在详情页全被标成 `is_finished: true` | 用 `/完结\|已完结/.test(html)` 扫描整页 HTML，命中了页面底部「猜你喜欢」推荐卡片里的已完结文案 | 完结状态、热度、作者、标签等详情元数据必须限定在详情头部信息容器内解析，严禁对整页 HTML 做模糊关键词正则 | [`checklist.md`](checklist.md#配方-2ssr-html-网页解析hosthtmlquery) |
| 2026-12-10 | 封面直取原图过大且占位图混入兜底 | 单张封面动辄 2+ MB（列表滑动卡顿、高流量）；或 `cover_fallbacks` 末尾混入站点通用占位图（`/placeholder/`） | 直接取 `<img src>` 原图而未解析响应式 `img[srcset]`；提取候选属性时把 `data-placeholder` 也收入 `cover_fallbacks` | 优先解析 `img[srcset]` 中的 `720w`/`360w` 缩略图作 `cover`，将原图降级放入 `cover_fallbacks`；过滤 `data:` 与 `/placeholder/` 占位图；竖版短剧海报须将 `media.coverAspect` 设为 `"portrait"` 而非 `"auto"` | [`scripts/verify-source.mjs`](../../scripts/verify-source.mjs)（`> 512 KiB` 警告）、[`checklist.md`](checklist.md#参考-c常见验收报错排障表) |
| 2026-12-10 | 开 `catalog.categories` 却漏配 `manifest.catalog.channels` | 源脚本实现了 `category()` 且验收曾跳过检查，但导入客户端后「分类」页完全不显示任何频道 | 客户端「分类」页按 `manifest.catalog.channels` 渲染频道入口，只开能力开关未声明频道列表会导致入口缺失 | `capabilities.catalog.categories: true` 必须与非空 `manifest.catalog.channels`（`[{ id, label, icon? }]`）成对声明；`category()` 只返回 `{ items, pagination }` | [`scripts/verify-source.mjs`](../../scripts/verify-source.mjs)、[`checklist.md`](checklist.md#参考-a能力声明与导出方法-11-对照表) |
| 2026-12-10 | 详情标签选择器写错与简介带块标题前缀 | 详情页 `tags` 恒为空 `[]`；简介正文开头多出「剧情详述 」等区块标题字样 | 凭习惯写 `a[href*='/tag/']` 未核对站点真实路径（如 `/video-tag/`）；直接取外层容器 `textContent` 把子标题文字也拼进了简介 | 必须对照真实详情页 HTML 写精确选择器（如 `.detail-tags a`），并剥离简介容器头部固定标签前缀（如 `^剧情(?:详述\|简介\|介绍)[:：]?\s*`） | [`scripts/probe-site.mjs`](../../scripts/probe-site.mjs) |
| 2026-12-10 | 分集付费标记拼接错乱与 402 盲返播放链 | 选集出现「第4金币集」等异常文案；点击会员/金币付费集时播放无明确原因，仅报底层网络/HLS 错 | 分集正则只剥离「会员」漏掉「金币/积分」再强行包成 `第X集`；`playback()` 未探活直接拼 URL 返回，跳过 `401/402/403` 状态判定 | 优先读取分集元素的结构化 `data-*` 属性（如集号、免费标记、付费方式）生成规范集名（如「第 4 集 · 金币」）；`playback()` 预取 `.m3u8` 时遇 `401/402/403` 抛出清晰付费提示，成功则内联 `playlist` + `playlistBaseUrl`（兼得 `#EXTINF` 真实时长且不增加总请求数），并按需附带 `headers` | [`methods.md`](methods.md) |
| 2026-12-10 | 列表逐卡读写 `host.storage` 与硬截断单页条目 | 解析 1 页 20–36 条卡片触发 40+ 次存储读写；列表每页被 `.slice(0, size)` 切掉后半段影片，总页数仅按「下一页」文案估成 `page + 1` | 在每张卡片解析循环内单独 `get`/`set` 分桶 KV；强行按入参 `size` 截断上游单页完整返回；分页器未解析最大页码 | 整页卡片先汇总 slug 再按桶批量读写一次 `host.storage`（字符串 ID 可用 8–16 桶、严守 ≤ 64 键与单值 ≤ 32 KiB 限额）；保留上游单页完整条目数，并从分页器链接提取真实最大页数 | [`host.md`](host.md#宿主接口)、[`checklist.md`](checklist.md#配方-3字符串-id--slug-固定-4-桶映射-4-键不爆-64-键配额) |
| 2026-12-10 | 能力声明虚标与播放直链缺头/缺 `mediaOrigins` | 仅支持 HLS 却声明 `playback.mp4: true`；或静态页面带子域媒体图/防盗链头未放行，客户端封面 403 或播放被安全策略拦截 | 套模板后未清理死代码和多余能力开关；只把根域名写入 `mediaOrigins`，漏掉通配子域或 `playback()` 的 `Referer`/`User-Agent` | `manifest.capabilities` 与实际导出方法、真实流格式严格 1:1 对齐，删除未调用的模板死代码；`mediaOrigins` 覆盖封面 CDN、站内子域与视频分片域名；防盗链站点在 `playback()` 显式返回 `headers` | [`scripts/verify-source.mjs`](../../scripts/verify-source.mjs)、[`host.md`](host.md#包与清单) |
| 2026-12-10 | 冷沙箱依赖内存 Map 或多集短剧忽略 `ep` | 从首页点进正常，重启应用或从收藏/历史直开详情、播放直接报「未找到影片」；或切第 2、3 集始终播第 1 集 | 字符串 ID 映射只放在全局变量内存里未写入 `host.storage`；`playback({ id, ep })` 始终取播放列表第 1 项而忽略 `ep` | 非数字 ID 必须做确定性 52-bit 哈希 + 持久化分桶映射，通过冷沙箱直开验证；`detail` 未知 ID 必须 `throw`；`playback` 必须按真实 `ep` 集号定位并现取最新地址（避免缓存过期签名直链） | [`scripts/verify-source.mjs`](../../scripts/verify-source.mjs)、[`checklist.md`](checklist.md#稳定正整数-id-选型冷沙箱直开必查) |
| 2026-12-10 | 加密媒体或 CF 盾站点的违规处理 | 在 JS 中手拼本地 `/img`/`/hls`/`/seg` 前缀或在 QuickJS 里尝试手工解密大图超时；遇到 Cloudflare/WAF 验证页硬猜伪造接口 | 混淆宿主本地代理路径与插件返回协议；试图绕过人机验证或凭空编造未验证接口 | 封面与播放一律返回上游原始 `https://` URL，加密封面/分片声明 `media.imageDecrypt` 或流级 `decrypt` 交由宿主原生解密；命中人机验证严禁绕过或编造，声明 `network.mode: "browser"` 并按离线 HTML 样本流程分析 | [`checklist.md`](checklist.md#配方-5封面防盗链解密hls-封装解包与流级声明式解密)、[`checklist.md`](checklist.md#配方-7cloudflare--人机验证站点networkmode-browser) |

## 新教训的追加方式

1. 确认问题是在真实制源、抓取、解析或验收中复现过的通用坑，而非偶发网络抖动。
2. 在上表末尾追加一行，保持 6 列格式：`| YYYY-MM-DD | 主题 | 症状 | 根因 | 规则（抓取/解析必查） | 验证或对应工具 |`。
3. 严禁写入具体第三方站点名、品牌名、真实域名或真实影片标题；若能固化进自动化校验，同步评估是否补进 [`scripts/verify-source.mjs`](../../scripts/verify-source.mjs) 或 [`scripts/probe-site.mjs`](../../scripts/probe-site.mjs)。
4. 追加后在仓库根目录运行 `node scripts/check-shell-purity.mjs` 与 `node scripts/check-doc-links.mjs`，确保壳净度 0 违规且链接全部有效。
