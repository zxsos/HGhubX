# 视频源插件

## 责任与事实来源

[插件开发指南](../source-plugins/README.md)是面向作者的接口入口，包字段、宿主原语与运行限额见[包格式与宿主接口](../source-plugins/host.md)。本页说明客户端内部边界：插件负责上游请求、解析和稳定 ID；客户端负责包导入、订阅适配、跨平台局域网互联、沙箱调用、媒体路由与本地片库。

| 边界 | 代码 |
| --- | --- |
| 包格式、版本、验证与分享包编解码 | [manifest.rs](../../src-tauri/src/source/manifest.rs)、[verify.rs](../../src-tauri/src/source/verify.rs) |
| 导入、更新、回滚、检测、激活、短链上传与深链队列 | [commands.rs](../../src-tauri/src/source/commands.rs)、[share_link.rs](../../src-tauri/src/source/share_link.rs)、[store.rs](../../src-tauri/src/source/store.rs)、[deepLink.ts](../../src/shared/lib/deepLink.ts) |
| MacCMS/TVBox 站点订阅解析、探测与适配 | [subscription.rs](../../src-tauri/src/source/subscription.rs)、[SubscriptionPicker.tsx](../../src/features/settings/SubscriptionPicker.tsx) |
| 跨平台局域网互联 v2（对称加密传输、多源互传、跨屏接力与旧版 TV 兼容） | [lan/mod.rs](../../src-tauri/src/source/lan/mod.rs)、[lan/discovery.rs](../../src-tauri/src/source/lan/discovery.rs)、[lan/crypto.rs](../../src-tauri/src/source/lan/crypto.rs)、[lan/http.rs](../../src-tauri/src/source/lan/http.rs)、[lan/sync.rs](../../src-tauri/src/source/lan/sync.rs)、[lan/legacy.rs](../../src-tauri/src/source/lan/legacy.rs)、[peer_store.rs](../../src-tauri/src/source/peer_store.rs)、[src/shared/lan/](../../src/shared/lan/useLanInterconnect.ts)、[LanInterconnect.tsx](../../src/features/settings/LanInterconnect.tsx)、[settings/lan/](../../src/features/settings/lan/LanSpace.tsx)、[LanHandoffModal.tsx](../../src/features/settings/LanHandoffModal.tsx)、[TvLanInterconnect.tsx](../../src/tv/TvLanInterconnect.tsx)、[tv/lan/LanSpace.tsx](../../src/tv/lan/LanSpace.tsx)、[TvHandoffModal.tsx](../../src/tv/TvHandoffModal.tsx)、[TvQrSyncModal.tsx](../../src/features/settings/TvQrSyncModal.tsx)、[tvSync.ts](../../src/tv/tvSync.ts) |
| 跨平台外部源文件接收与自动导入 | [file_import.rs](../../src-tauri/src/source/file_import.rs)、[SourceFileImports.kt](../../src-tauri/android/SourceFileImports.kt)、[ios_file_open.m](../../src-tauri/src/ios_file_open.m)、[sourceFileImport.ts](../../src/shared/lib/sourceFileImport.ts)、[AcceptedApp.tsx](../../src/app/AcceptedApp.tsx) |
| QuickJS 沙箱调用、网络与持久宿主原语 | [runtime.rs](../../src-tauri/src/source/runtime.rs)、[业务 IPC](../../src-tauri/src/api/)、[authors.rs](../../src-tauri/src/authors.rs) |
| 插件声明式账号表单、验证码与认证载荷 | [auth.rs](../../src-tauri/src/source/auth.rs)、[authForm.ts](../../src/features/account/authForm.ts)、[AuthFormFields.tsx](../../src/features/account/AuthFormFields.tsx)、[LoginModal.tsx](../../src/features/account/LoginModal.tsx) |
| 前端接口、管理面板、检测清理、短链分享与首启引导 | [api.ts](../../src/shared/api/api.ts)、[types.ts](../../src/shared/api/types.ts)、[SourceManager.tsx](../../src/features/settings/SourceManager.tsx)、[SourceOnboarding.tsx](../../src/app/startup/SourceOnboarding.tsx)、[useSourceChecks.ts](../../src/features/settings/useSourceChecks.ts)、[sourceOrganization.ts](../../src/features/settings/sourceOrganization.ts)、[TV 设置页](../../src/tv/SettingsPage.tsx) |
| 标准版与 TV 的源自动更新入口 | [sourceAutoUpdate.ts](../../src/shared/model/sourceAutoUpdate.ts)、[store.tsx](../../src/shared/model/store.tsx)、[TvProvider.tsx](../../src/tv/TvProvider.tsx) |
| 多端快捷切源与原地恢复弹层 | [quickOverlays.ts](../../src/shared/model/quickOverlays.ts)、[ActiveSourcePill.tsx](../../src/shared/ui/ActiveSourcePill.tsx)、[ErrorRecoveryActions.tsx](../../src/shared/ui/ErrorRecoveryActions.tsx)、[useLongPress.ts](../../src/shared/ui/hooks/useLongPress.ts)、[SourceQuickSwitcher.tsx](../../src/features/settings/SourceQuickSwitcher.tsx)、[TvSourceSwitcher.tsx](../../src/tv/TvSourceSwitcher.tsx)、[remote.ts](../../src/tv/remote.ts) |
| 作者工具、预检与离线样例 | [pack-source.mjs](../../scripts/pack-source.mjs)、[source-preflight.mjs](../../scripts/lib/source-preflight.mjs)、[demoSource.ts](../../src/shared/lib/demoSource.ts)、[demo-offline](../../examples/sources/demo-offline/) |

### Tauri 命令与落盘布局

命令均注册于 [`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 的 `generate_handler!`：

- **源管理与订阅（14 个，`commands.rs`）**：`source_state`、`source_import`、`source_resolve_import`、`source_probe_subscription`、`source_import_subscription`、`source_activate`、`source_rollback`、`source_remove`、`source_remove_many`、`source_set_allow_untrusted`（持久化 `allow_untrusted`；当前 `verify.rs` 中 `TRUSTED_KEYS` 为空且不做内置白名单过滤）、`source_create_share_link`、`source_check_update`、`source_test`、`source_take_deep_link`。
- **外部源文件导入队列（2 个，`file_import.rs`）**：`source_peek_file_import`、`source_ack_file_import`。
- **插件账号验证码（2 个，`auth.rs`）**：`api_auth_send_code`、`api_auth_captcha`（同时 `api_login`/`api_register` 复用 `source/auth.rs` 的载荷组装与保留键校验）。
- **局域网互联 v2（17 个，`lan/mod.rs`）**：`lan_session_start`、`lan_session_stop`、`lan_session_update_config`、`lan_get_config`、`lan_discover_refresh`、`lan_connect`、`lan_connect_cancel`、`lan_respond_request`、`lan_disconnect`、`lan_fetch_peer_catalog`、`lan_push_sources`、`lan_pull_sources`、`lan_sync_state`、`lan_update_local_snapshot`、`lan_send_handoff`、`lan_list_peers`、`lan_unpair_peer`；事件覆盖 8 个 `hg:lan-*`（`hg:lan-peers-changed`、`hg:lan-incoming-request`、`hg:lan-outgoing-sas`、`hg:lan-session-connected`、`hg:lan-session-closed`、`hg:lan-sources-received`、`hg:lan-sync-received`、`hg:lan-handoff`）。
- **旧版 TV 局域网推源与双向同步兼容（12 个，`lan/legacy.rs`）**：`source_lan_push_start`、`source_lan_push_stop`、`source_lan_push_status`、`source_lan_push_to_tv`、`tv_peer_start`、`tv_peer_update_snapshot`、`tv_peer_discover`、`tv_peer_list`、`tv_peer_remove`、`tv_peer_pair_qr`、`tv_peer_pair_code`、`tv_peer_sync`（保留以兼容旧版 `tv-v3.4.0`/`3.4.1` 及浏览器推源）。
- **本地存储路径**：源注册表、各版本包体与插件 KV 保存在 `<app_data_dir>/sources/{registry.json,<id>/releases/<ver>/package.json,<id>/state.json}`；已配对设备与本机互联配置保存在 `<app_data_dir>/lan_peers.json`（上限 20 台，Unix 权限 `0600` 原子写入，`pair_key` 仅保留在 Rust 侧且 `Debug` 脱敏不暴露给前端）。

## 运行时路径和失败行为

1. **导入、深链与订阅适配**：
   - 导入接受原始 JSON、`.hgsrc`、`hghubx-src://`（兼容既有单源压缩载荷）、`hghubx-bundle://`（多源压缩分享包）、`hghubx://import?url=|src=|code=` 深链与远程 URL（裸 `host/path` 自动补 `https://`；关闭严格模式时允许 `http://`）。
   - `source_resolve_import` 先识别 MoonTV/LunaTV `api_site` 与 TVBox `sites`（`type: 1` 或 `/provide/vod`）订阅清单（支持裸 JSON、Base64、Base64URL、Base58，上限 200 项，仅接受符合网络策略的 HTTPS 接口），再识别多源分享包 `hghubx-bundle://`（最多 64 个源，按 `manifest.id` 去重，4 并发执行包校验/签名/QuickJS `init` 后安装并在 `activate` 为真时激活首个成功源）；`source_import` 仅接单源包并拒绝订阅与多源分享包。`source_probe_subscription` 以 6 并发核验 `ac=detail` 与可播 HLS（`#EXTM3U`）/MP4 可达性；`source_import_subscription` 以 4 并发拉取叶分类并生成内置 MacCMS v10 QuickJS 源包。
2. **安装、更新与回滚**：
   - 包校验与自签完整性检查通过后调用可选 `init` 再落盘，初始化失败保留旧版。
   - `source_check_update` 与 TV `/peer/sync` 强制同 ID 且三段版本号严格更高（`semver_gt`）；手动覆盖导入允许同版本或旧版本，版本不同时保留 `previous_version` 供 `source_rollback` 回滚。
3. **沙箱调用与能力门控**：
   - `SourceStore::bind` 启动时仅急加载 `registry.json` 与当前激活源的当前版本 `package.json`/`state.json`，未激活源、回滚版本与未访问 KV 均按需懒加载，并在加载/安装 `SourcePackage` 时一次性预计算 `code_sha256`（`OnceLock` 缓存，以 `Arc<SourcePackage>` 共享）；升级后若旧 `registry.json` 缺少 `account` 字段，`bind()` 与 `activate()` 会在加载磁盘 `package.json` 时自动补齐 `manifest.account`。插件 `kv_set` 立即更新内存态可读，并按约 250ms 异步合并落盘（移除源、同步环境与进程退出前强制同步刷盘）。
   - 激活源后，Rust 业务 IPC 直接把 JSON 参数转发给激活源，经并发信号量（上限 10）受控调度，**每次调用仍新建独立 QuickJS `Runtime` 与 `Context`**（不跨调用复用已求值模块上下文，确保 `auth.token` 与模块闭包严格隔离）并施加完整内存/栈/中断超时/沙箱限制（不在 Rust 业务入口预检 `manifest.capabilities`，未实现方法返回明确错误；`authors.rs` 将缺方法映射为 `supported: false`；`lines/probe.rs` 通过单次调度回退机制在同一个 VM 内完成 `probeLine ?? home` 探测，且 `auto_pick()` 限制 5 路并发并在首个健康命中后 300ms 宽限窗内选优）。
   - `HOST_SHIM_JS`、`INVOKE_SCRIPT_JS` 与插件源码均经 `rquickjs::Module` 字节码缓存（插件按 `(source_id, version, code_sha256)` 存入上限 16 项 / 8 MiB 的 `BYTECODE_CACHE`），跨次调用复用字节码而不共享任何运行时状态；`INVOKE_SCRIPT_JS` 兼容同步返回与 `Promise`/`async` 插件方法（检测到 thenable 时在同一次调用的 `deadline` 与内存限额内经 `Runtime::execute_pending_job()` 驱动微任务队列落定并保留完整 `__authError`/`__httpError`/`__hostError`/`__appError`/`__sourceError` 错误映射，永不落定的 `Promise` 在队列排空后直接报错）。`manifest.network.origins` 与 `manifest.network.mediaOrigins` 上限均为 64 项并支持严格子域通配符 `https://*.<domain>.<tld>`（至少两级合法域名标签，拒绝 `https://*`、`https://*.com`、嵌套 `*`、端口、路径、查询串、认证信息、IP 字面量及本机/保留域；`publishOrigins` 仍限 16 项精确 HTTPS origin，`updateUrls` 仍限 8 项精确 HTTPS 地址；通配符项仅用于 `host.fetch`/诊断白名单匹配，不作为固定线路展示、默认 `baseUrl` 或 `trusted_auth_origin`，且每次实际请求仍经 `network_policy::parse_target`、DNS 固定与私网/SSRF 校验，预检规则在 `scripts/lib/source-preflight.mjs` 与 `manifest.rs` 1:1 对齐）。`host_http_request` 按 `content-length` 预分配响应缓冲并优先零拷贝 `String::from_utf8`，`host.fetch` 对所有调用（含普通业务调用与 `check_only` 检测）统一按当前沙箱总 `deadline` 剩余时间夹紧单次请求超时并以 `tokio::time::timeout` 包装返回 `NET_TIMEOUT`，防止慢速源在 `block_on` 期间超期占满 `QUICKJS_SEM`（上限 10）与阻塞线程；`host.fetch` 支持可选 `responseType: "base64"` 返回原始二进制 Base64（`bodyBase64`）、可选 `redirect: "manual"`、以及受同源业务域边界约束的 `cookies` / `res.cookies` / `res.cookieHeader`（对 `publishOrigins`、一键检测与跨 origin 重定向严格隔离，且跨 origin 重定向同步剥离 `Authorization`），脚本也可通过 `err.code = "APP_ERROR"` / `err.userFacing = true` 显式透传经单行清洗的业务错误文案；`host.fetch` 与 `host.htmlQuery` 直接返回 `rquickjs::Object`/`Array`（避免 `serde_json::to_string` → `JSON.parse` 二次拷贝）；单次调用内的 `host.htmlQuery` 经 `rquickjs::String::to_cstring` 借用文本并用 128 位非加密哈希索引 `HtmlDocCache`（上限 4 份文档 / 4 MiB 原始 HTML），同一份 HTML 多次选择器查询只解析一次，调用结束即释放。`manifest.capabilities` 与 `manifest.account` 在前端门控页面、表单与账号子能力显隐，Rust 在清单校验、`source_test`、`capabilities.lines` 以及 `source/auth.rs` 认证入口执行校验。
   - 地址策略、超时、授权及 KV 由宿主处理（具体内存/栈/响应体积与每源 64 键限制见 [包格式与宿主接口](../source-plugins/host.md#宿主接口)）。插件返回的 JSON 由调用端解释。
4. **跨平台局域网互联 v2 与旧版 TV 兼容**：
   - 模块拆分在 [`src-tauri/src/source/lan/`](../../src-tauri/src/source/lan/mod.rs)（`mod.rs` 会话与命令协调、`discovery.rs` 三层发现、`crypto.rs` 加密握手、`http.rs` TCP 监听与路由、`sync.rs` 多源目录/传输/状态同步/接力、`legacy.rs` 旧版 v1 兼容）：
   - **默认页面作用域 + 可选后台监听**：桌面、手机与 TV 打开「局域网互联」页面（或 TV 无源引导页）时启动可被发现会话，离开页面或隐藏超过 10 秒自动停止监听不常驻端口；全端（桌面、手机与 TV）统一优先绑定固定 TCP 端口 `17656`（冲突时回退系统分配端口 `0`）。当用户显式开启「允许已配对设备随时连接」（默认关闭，持久化于 `lan_peers.json` 与 `hghubx_lan_bg_sync_v1`）后，离开「局域网互联」页面或应用启动时以 `discoverable: false` 维持 TCP 与静默被动 UDP `17655` 监听：不主动定时广播，仅对已配对 `device_id` 的探测单播回复 `hello`（对未配对设备保持完全静默，前后台切换时发送 `backgroundOnly: true` 的 `bye` 使未配对端即时下线而已配对端保持在线）；应用回到前台或网络恢复时幂等自愈监听句柄；在未打开「局域网互联」页面时调用 `lan_discover_refresh`（如跨屏播放接力弹窗）会执行一次短时单发 UDP 探测以发现后台在线的已配对设备；标准版与 TV 端均支持在离线已配对设备菜单直接点击「连接」直连其上次端口。
   - **三层同网段发现**：① 原生网卡枚举（Unix `getifaddrs`/Windows `GetAdaptersAddresses`）计算本地私网 IPv4 与子网广播地址，在 UDP `17655` 收发 `HGHUBX_DISCOVER_V2`（TV 同时兼容回复 `HGHUBX_DISCOVER_V1`）；② iOS 受 TN3179 限制无法发送广播时，退回向本机 `/24` 网段限速单播探测（同时探测已配对设备上次 IP）；③ 二维码（`http://<ip>:<port>/?t=<token>&v=2`）与手动 `IP:端口` + 4 位连接码兜底（有效期 600 秒，连续输错 5 次锁定）。
   - **对称加密通道与安全边界**：直连 `tokio::net::TcpStream` 严格限制 RFC1918 私网 IPv4 且端口 `>= 1024`，入站同样拒绝非 RFC1918 来源，并设 `MAX_CONNECTIONS = 16` 信号量、按 IP 每分钟 5 次限流与单次仅 1 个待确认弹窗；握手采用 ECDH P-256 + HKDF-SHA256 派生双向 AES-256-GCM 密钥（64 位防重放滑动窗口、大于 4 KiB 负载 gzip 压缩）与 4 位核对码（SAS），双方「记住此设备」后各自本地经 HKDF 派生持久化 `pair_key`（不经网络传输，查验采用 `ring::constant_time` 常量时间比对）。
   - **多源互传、状态同步与播放接力**：连接后先经 `lan_fetch_peer_catalog` 比对双方源清单状态（`new`/`upgrade`/`same`/`older`/`conflict`），`lan_push_sources`/`lan_pull_sources` 仅传本地已安装包体（拒绝远程 URL、逐包执行 `validate_package` + `verify_package` + QuickJS `init`、绝不触碰插件 `state.json` 凭据/KV）；`lan_sync_state` 交换按 `sourceId` 分桶的片库与偏好（`lineBySource` 经 `network_policy::parse_target` 与对应源 `manifest.network.origins` 校验）；`lan_send_handoff` 支持将当前视频/帖子与集数、播放秒数投送至同局域网已配对设备并触发 `hg:lan-handoff`。
   - **旧版兼容**：保留 `/`, `/push`, `/sync`, `/pair`, `/peer/sync` 路由与浏览器 HTML 推源页及 `hg:tv-sync-pushed`、`hg:source-pushed`、`hg:tv-peers-changed`、`hg:tv-sync-applied` 事件，保持与 `tv-v3.4.0`/`3.4.1` 互通。
5. **媒体路由、状态隔离与错误语义**：
   - 视觉和播放只使用客户端媒体路由。源线路与普通媒体地址分离，详见[上游线路](upstream-lines.md)和[网络、代理与媒体](network-proxy-media.md)。
   - 插件 KV 随源 ID 持久化，不随线路切换或同 ID 更新丢弃；移除源会删除对应 KV。用户的本地片库独立，不能用卸载源或清空片库代替 ID 兼容迁移。
   - 成功空列表与方法失败必须分开。浏览器里看到「无结果」不代表请求成功，排查时应核实插件是否把 HTTP 错误吞成空数组。已安装源的 `source_test` 只核对所选列表方法和条目数组，不保证详情或播放可用（区别于订阅导入前的 `source_probe_subscription` 播放探测）。
6. **短链分享与检测清理**：
   - 标准版「设置 → 视频源」下线旧剪贴板口令导出，改由单源菜单「分享链接」与批量管理「分享所选（N）」统一调用 `source_create_share_link(ids)`（仅导出包体，不含插件 KV、凭据与本地整理状态；单源编码为 `hghubx-src://`，多源编码为 `hghubx-bundle://`，上限 64 个源且客户端侧载荷与多源包解压上限均为 20 MiB；实际上传上限仍受对应托管服务限制，单站点返回 413/206 时自动回退下一候选）经 [`share_link.rs`](../../src-tauri/src/source/share_link.rs) 与 `host_http_request_with_body_limit`（为 multipart/JSON 封包预留 4 KiB 头部余量，不放宽插件 `host.fetch` 的 256 KiB 请求体上限）按序上传至公开短链托管服务：首选 `https://shz.al/`（multipart `e=1d`），失败依次回退 `https://pb.nichi.co/`、`https://bpa.st/api/v1/paste`（`expiry=1day`，返回 `/raw/<slug>`）与 `https://nullpaste.org/api/v1/pastes`（`NP-Expiry: 1d`）；每个候选单次 20 秒超时并固定各自 `allowed_origins`，严格校验返回的 HTTPS 域名白名单与单段安全路径（绝不记录正文或服务商删除令牌）；生成约 24 小时后自动失效的临时短链并复制到剪贴板，自动复制失败时切入面板内只读短链视图供重试或手动复制，上传失败时同步弹出 `toast` 并更新面板错误提示。
   - 已安装视频源支持按上次检测状态（「检测未通过」含 `unreachable`/`failed`、「检测通过」仅 `passed`，未检测项不归入任一状态）筛选；在「批量管理」中显示各源最近检测标签并提供「仅未通过」勾选，非批量状态下存在未通过项且已安装至少 2 个源时提供「清理未通过（N）」快捷入口预选未通过项并沿用二次移除确认；批量或单条移除清零当前未通过项后自动退回「全部」筛选。
7. **跨平台外部源文件接收与直接导入留页**：
   - Android、桌面端（Windows/macOS/Linux）与 iOS 标准版均支持从系统文件管理器、访达、资源管理器「打开方式」、拖拽启动或系统分享面板将外部 `.json`/`.hgsrc` 源包或订阅文件交给 HGhubX 导入（HarmonyOS 受 CI 动态生成 `EntryAbility.ets` 与 `module.json5` 锚点限制，暂不接入系统外部文件 `Want`，仍保留应用内「文件」选源与口令/链接导入）。
   - Android 继续由原生 [SourceFileImports.kt](../../src-tauri/android/SourceFileImports.kt) 与 `window.__HG_SOURCE_IMPORT__` 承接（`displayName()` 在后台 `worker.execute` 中查询 `ContentResolver`，不阻塞主线程锁）；桌面端与 iOS 统一由 Rust [file_import.rs](../../src-tauri/src/source/file_import.rs) 按相同 FIFO 契约承接（上限 8 条、按规范路径去重、单文件上限 20 MiB、仅保留去控制字符的 120 字基名、绝不记录原始路径或文件内容）：拒绝命令行参数（`-`）、非 `.json`/`.hgsrc` 扩展名、远端 `file://` 主机、`/proc/`/`/sys/`/`/dev/` 及非普通文件，后台线程以 `Read::take(20 MiB + 1)` 限长读取（iOS 包裹 `NSURL` 安全作用域访问），去除 UTF-8 BOM 后放行 `hghubx-src://`、`hghubx-bundle://` 或顶层 JSON 对象，失败精确映射为 `too_large`/`empty`/`invalid_json`/`read_failed`，并通过仅派发 `hg:source-file` 事件的常量脚本通知前端（不经 `eval` 传递文件内容）。
   - 前端 [sourceFileImport.ts](../../src/shared/lib/sourceFileImport.ts) 优先读取 Android 同步桥，无桥时通过 `source_peek_file_import`/`source_ack_file_import` 轮询并消费（同步清态 + 单调代次 + 已确认 ID 守卫，避免异步确认期间重复弹窗）；有效文件直接调用 `source_resolve_import` 加载，订阅 JSON 直入站点选择器，仅在读取或校验失败时弹窗展示文件名与原因，包校验、签名与初始化流程不变。
   - 应用内「文件」选源入口（[SourceManager.tsx](../../src/features/settings/SourceManager.tsx) 与 [SourceOnboarding.tsx](../../src/app/startup/SourceOnboarding.tsx)）在选定非空文件后直接发起导入，不把文件内容写入输入框等待二次点击「导入」（空文件或读取失败直接提示错误，不覆盖已有草稿）。在「设置 → 视频源」（含从无源引导页打开的设置页）导入或切换活动源后，客户端仅清理内容子页面并保留设置页面与「视频源」管理面板，不立即自动返回主页；直接在首次无源引导页导入并激活后仍直接进入主页。
8. **多端快捷切源与原地恢复弹层**：
   - 当运行环境支持视频源插件（`sourceStateStatus === "ready"` / TV `sourceState !== "unsupported"`）时，支持直接呼出轻量级「切换视频源」面板（一键切换并关闭，底部提供「管理视频源」直达完整管理页）；当已安装源超过 6 个时自动展示搜索框与分组筛选胶囊，并直接读取已持久化的 `hghubx_source_checks_v1` 展示健康状态点（打开时不发起网络探测）：
   - 桌面端（Windows/macOS/Linux）：侧栏顶部常驻当前视频源胶囊（即使 `capabilities.home === false` 也可见），支持单击、`Ctrl/Cmd+Shift+S` 全局切换（输入框内忽略）以及长按/右键侧栏「首页」（及键盘聚焦按 `ContextMenu`/`Shift+F10`），弹出居中 `Modal`；
   - 移动端（Android/iOS/HarmonyOS/iPhone Duo 含侧栏）：「搜索」「分类」「我的」顶栏、首页错误/空态及无首页无搜索源的顶部条展示当前视频源胶囊（不干扰视频流画面），长按「首页」约 420 ms（滑动超过 10 px 或触发底栏横划即取消）仍可呼出底部 `Sheet`；
   - 原地故障恢复：标准版根部通过 [quickOverlays.ts](../../src/shared/model/quickOverlays.ts) 按需懒加载挂载 `LinePicker`、`ProxySettingsOverlay` 与 `SourceQuickSwitcher`，打开时使底层页面 `inert` 并暂停播放、关闭不弹栈；首页加载失败、Feed 与内嵌播放器报错页在「重试」下方按实际能力展示「切换线路」「切换视频源」「代理设置」，播放设置面板在 `capabilities.lines` 为真时同步提供「切换线路」快捷项；
   - Android TV：遥控器聚焦侧栏「首页」时按住确认键（OK/Enter 约 500 ms，短按松手仍正常回首页）或按菜单键（`ContextMenu`/`F2`/Android `KEYCODE_MENU`），亦兼容飞鼠/鼠标长按与右键，弹出 `TvModal` 并可通过「管理视频源」直达「设置 → 视频源」。

## 验证命令

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib source::
node scripts/test-lan-sync-merge.mjs
pnpm exec tsc -p sdk/source-plugin/v1/tsconfig.json
node scripts/pack-source.mjs examples/sources/demo-offline --check
node scripts/check-shell-purity.mjs
```

标准版 [CI](../../.github/workflows/ci.yml) 在前端校验里独立检查 v1 的 [SDK 类型声明](../../sdk/source-plugin/v1/index.d.ts)。
作者预检和离线示例的打包流程见[开发指南](../source-plugins/README.md#3-预检打包和导入)；
预检不执行第三方代码，运行时兼容性仍由客户端导入与相应功能验证。
