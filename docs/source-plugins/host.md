# 源包与宿主接口 v1

这是 [视频源插件开发指南](README.md) 的包和宿主参考。业务方法见[插件方法参考](methods.md)。实际边界由
[包校验](../../src-tauri/src/source/manifest.rs)、[签名](../../src-tauri/src/source/verify.rs)及
[QuickJS 宿主](../../src-tauri/src/source/runtime.rs)决定。

## 包与清单

| 字段 | v1 规则 |
| --- | --- |
| `schemaVersion` | 包和 `manifest` 两处均是数字 `1` |
| `manifest.id` | 3～96 位小写 ASCII 字母、数字、点、横杠、下划线；首尾是字母或数字；不含连续点 |
| `manifest.name` | 非空，不超过 80 个字符且不含尖括号；`description` 和 `author` 可省 |
| `manifest.version`、`manifest.apiVersion` | 建议用三段数字如 `1.0.0`；版本文本最多 32 字节；API 版本用字符串 `"1"` |
| `manifest.runtime` | `kind: "quickjs"`；开发目录可用相对入口，成品 `entry: "inline"` |
| `manifest.capabilities` | 用布尔值声明支持的模块和播放格式；声明与方法的关系见[方法参考](methods.md) |
| `manifest.catalog` | 可选 `shortcuts`（最多 8 项）、`channels`（最多 24 项）；每项需 `id`、`label`，可有 `icon`、`sorts`；频道可额外配置 `kind`、`preview` |
| `manifest.links.videoIdPathPattern` | 可选；匹配当前源的 URL 路径，首个捕获组应是可用的数字影片 ID；字段最多 128 字节 |
| `manifest.media.imageDecrypt` | 仅在封面实际需要时使用；`algorithm: "aes-128-cbc"`；`key`、`iv` 为 16 字节 ASCII，或解码为 16 字节的 Base64／Base64URL |
| `code` | 内联 JavaScript，非空，最多 256 KiB；JSON 输入和分享口令输入各最多 512 KiB |
| `updateUrls` | 可选，成品顶层的 HTTPS 地址数组，最多 8 项；开发目录里写在 `manifest.json` 顶层，由打包工具移到包顶层 |
| `signature` | 可选；含 `algorithm`、`keyId`、`publicKey` 和 `sig`，自签包必须附公钥 |

`catalog.shortcuts` 和 `catalog.channels` 的 `sorts` 最多 16 项，可为字符串 key 或
`{ key, name, default? }`。每组至多一个 `default: true`；未指定时用第一项。
频道 `preview` 可配 `limit`（1～20）、`cate`、`moreLabel`、`moreCate`、`moreName`
及 `moreKind: "channel" | "ranks"`。字段类型见[类型声明](../../sdk/source-plugin/v1/index.d.ts)。
分享口令由打包工具生成；是 `hghubx-src://` 加上 gzip 后的 Base64URL 文本。

### 网络地址分流

| 清单字段 | 作用 |
| --- | --- |
| `network.origins` | 业务 API 固定线路；首项是默认地址。正常业务应读取 `host.info.baseUrl`，不要在脚本里覆盖用户的线路选择 |
| `network.mediaOrigins` | 封面、媒体及播放链需要的域，用于客户端的本地媒体路由；不能把它当业务 API 的通用放行列表 |
| `network.publishOrigins` | `discoverMirrors` 读取发布页所需的地址；另可使用 `origins` 中的地址 |
| `updateUrls` | 独立的包更新地址；不自动加入业务请求白名单 |

每类网络地址最多 16 项；用 HTTPS origin 声明域名和可选端口，不把路径或凭据写进
origin。重定向也必须经过宿主的地址与网络校验。登录凭据只用于所属且获授权的线路；
不要自行把凭据转发给发布页、第三方媒体域或其他镜像。详见[线路子系统](../subsystems/upstream-lines.md)。

## 宿主接口

每次调用都会加载源脚本和建立独立 QuickJS 上下文，`host` 既是全局对象，也作为方法第二个参数传入。
方法应直接返回可序列化的 JSON 值：宿主不会等待 `Promise`。全局变量不是跨调用存储。

| 接口 | 入参、返回及边界 |
| --- | --- |
| `host.info` | 只读对象：`sourceId`、`name`、`version`、`baseUrl`、三类地址清单和 `limits` |
| `host.auth.token` | 当前调用受授权时的令牌，否则为 `null`；不要持久化，不要把它写入错误与返回数据 |
| `host.fetch(req)` | 同步；`req: { url, method?, headers?, body?, timeoutMs? }`；支持 GET、POST、HEAD、PUT、DELETE，默认 GET；返回 `{ ok, status, url, headers, text }`；非 2xx 要检查 `ok`，网络和策略错误会抛出异常 |
| `host.htmlQuery(html, selector)` | 同步；返回 `{ text, html, attrs }[]`；输入最多 2 MiB，CSS 选择器最多 256 字节，最多返回 200 项 |
| `host.crypto` | 摘要、随机数、Base64、临时 ECDH、AES-GCM、HMAC；参数和返回见[类型声明](../../sdk/source-plugin/v1/index.d.ts) |
| `host.storage.get(key)` | 返回字符串或 `null` |
| `host.storage.set(key, value)` | 存 UTF-8 字符串；传 `null` 删除；超限或落盘错误抛出异常 |

运行时内存上限 16 MiB、栈 512 KiB。常规脚本执行时限 12 秒，初始化、线路探测等调用可用更短时限；
`host.info.limits.timeoutMs` 是本次配置。`host.fetch` 有独立的 HTTP 超时，最多跟随 5 次重定向；
请求体最多 256 KiB、响应体最多 2 MiB。宿主会丢弃 `Host`、`Cookie`、`Proxy-Authorization`
等受限请求头，也不会把 `Set-Cookie` 返回给脚本。

### 存储与稳定 ID

存储按源 ID 隔离，**一源最多 64 个键、键长最多 128 字节、单值最多 32 KiB**。同一源的各方法、
线路和版本共享这份配额。分类索引、榜单缓存等同样占键数；已过期的值不会自动释放键。

不要给每部影片单独占一个键，更不要在写入失败后返回已经失去映射的 ID。优先使用可直接从 ID
定位的上游标识；必须保存映射时，明确分桶、容量、迁移与重建规则，并保证历史与收藏中的旧 ID
可以访问。缓存缺失不是“上游无此影片”；两类失败应分开报告。

### 签名及信任

v1 自签使用 Ed25519。公钥为无填充 Base64URL 的 32 字节原始公钥，签名是同样编码的 64 字节签名。
[签名代码](../../src-tauri/src/source/verify.rs)定义被签名的字段：源 ID、版本、API 版本、运行时类型、
三类网络地址、更新地址、封面解密参数和脚本摘要；**不是整个清单**。当前客户端没有内置受信任公钥；
附带公钥且签名匹配代表自签完整性，不代表官方认证，不要仅凭 `keyId` 识别发布者。
