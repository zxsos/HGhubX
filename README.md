> ### ⚠️ 中国大陆下载与传播限制
>
> **禁止在中国大陆地区下载、复制、分享、传播本软件及通过本软件获取的相关资源；不得提供相关下载链接或传播服务。**
>
> 本条亦适用于相关安装包、更新包、镜像与转发。若不符合本条要求，请停止获取、传播本应用并退出。

<div align="center">

<img src="hghubx.svg" alt="HGhubX" width="128" height="128" />

# HGhubX

**纯壳插件化跨平台视频客户端 · Rust + Tauri 2**

不内置任何视频源 · Windows / macOS / Linux / Android / Android TV / iOS / HarmonyOS

[下载与安装](#下载与安装) · [导入视频源](#导入视频源) · [使用须知与免责声明](#使用须知与免责声明) · [插件开发](#视频源插件开发) · [工程入口](#工程入口) · [TG 反馈群](https://t.me/HGhubX)

</div>

> ⚠️ 本项目仅供**学习与技术交流**，不内置视频源，也不提供、存储或分发任何音视频内容；自 `v1.1.0` 起采用 [PolyForm Noncommercial 1.0.0](LICENSE)（**仅限非商业用途**）。官方唯一发布渠道为 [GitHub Releases](https://github.com/zxsos/HGhubX/releases)。

## 下载与安装

官方唯一发布渠道为 [GitHub Releases](https://github.com/zxsos/HGhubX/releases)。发布分为**标准版**（`v*`）与 **Android TV 独立版**（`tv-v*`）两条渠道：

| 平台 | 发布渠道 | 安装包与说明 |
| --- | --- | --- |
| **Windows** | 标准版（`v*`） | `x64-setup.exe`（安装版）、`x64_portable.zip`（便携版） |
| **macOS** | 标准版（`v*`） | `universal.dmg`（Apple Silicon／Intel 通用） |
| **Linux** | 标准版（`v*`） | `amd64.deb`、`x86_64.rpm` |
| **Android（手机／平板）** | 标准版（`v*`） | 按设备架构选择 `arm64.apk`、`arm.apk` 或 `x86_64.apk`（应用标识 `com.hghubx.app`） |
| **Android TV（电视／盒子）** | TV 独立版（`tv-v*`） | 按设备架构选择 `HGhubX-TV_*_arm64.apk`、`arm.apk` 或 `x86_64.apk`（应用标识 `com.hghubx.tv`，面向遥控器焦点导航；**请勿在电视上安装手机版**） |
| **iOS** | 标准版（`v*`） | `ios.ipa`（未签名，需自行签名安装） |
| **HarmonyOS** | 标准版（`v*`） | `ohos_arm64_unsigned.hap`（未签名，需自行签名安装） |

同签名、同应用标识覆盖安装可保留本地视频源、收藏与观看记录。问题反馈请优先提交 [GitHub Issues](https://github.com/zxsos/HGhubX/issues)，也可加入 [TG 反馈群](https://t.me/HGhubX) 交流与获取发布动态。

## 导入视频源

HGhubX 为纯壳播放客户端，**不内置任何在线视频源**，需导入第三方视频源插件或兼容的站点订阅后使用。

- **首次体验**：首次启动可在「导入视频源」页通过「试用离线示例源」了解界面与操作，体验后可随时「移除示例源」。
- **支持的格式**：
  - **HGhubX v1 视频源包**：支持导入 `.json`／`.hgsrc` 文件、`hghubx-src://` 分享口令或 HTTPS 链接。
  - **MacCMS 站点订阅**：兼容 MoonTV／LunaTV 的 `api_site` 清单与 TVBox 的 `sites` 清单（支持裸 JSON、Base64、Base64URL、Base58；仅选取 `type: 1` 或接口含 `/provide/vod` 的 HTTPS MacCMS v10 JSON 接口，不运行 TVBox JAR，也不抓取网页详情）。
- **导入入口**：
  - **手机／电脑**：在首次启动的「导入视频源」页，或进入「设置」→「视频源与连接」→「视频源」提交源包或订阅清单；订阅清单会在「订阅清单」中勾选后点击「导入所选」。
  - **Android TV**：支持局域网推送单个 v1 源包或分享口令；若使用站点订阅，请先在手机端导入并启用要同步的站点，再让手机与电视处于同一局域网，电视端打开首次启动的「导入视频源」或「设置」→「手机同步」，手机端打开「设置」→「视频源与连接」→「连接 TV」扫码或输入配对码点击「配对并同步」（已配对后可用「双向同步」）。

订阅识别规则、网页详情限制与局域网推源细节见 [站点订阅兼容](docs/source-plugins/README.md#站点订阅兼容)。

## 使用须知与免责声明

### 免责声明

- 本项目仅供**学习与技术交流**，不提供、不存储、不分发任何音视频内容，与任何内容提供方无关联，作者不参与内容的制作、上传与分发。
- 所有内容均来自使用者自行导入的第三方视频源或上游站点，版权归原作者与上游站点所有。
- 本项目仅在 [GitHub Releases](https://github.com/zxsos/HGhubX/releases) 发布；任何第三方修改版均与作者无关，请自行甄别。
- 使用者应自行遵守所在地法律法规；因使用本项目产生的任何后果由使用者自行承担。
- 如您是版权方、上游站点、平台或有关机构，认为本仓库或官方发布渠道的内容涉及您的权益，请通过 [GitHub Issues](https://github.com/zxsos/HGhubX/issues) 联系；维护者会尽快核实并配合处理，包括修改或移除内容、暂停功能、停止维护、归档或调整仓库可见性。

### 使用须知

- **以访客身份正常使用**：像普通访客一样浏览即可，请勿滥用本项目。
- **不要给上游增加压力**：本项目本身不提供下载功能，请勿改动代码去做批量下载／批量抓取，也不要高频轮询、并发轰炸接口或挂机刷播放量；内置的封面与播放列表缓存请不要改小或关掉。
- **尊重上游版权**：不要去除水印与站点标识，不要把剧集搬运、转码、修改后二次分发到别处（网盘、资源站、其他 App 等），更不能改完拿出去出售。
- **不要公开传播接口与直链**：接口地址、播放直链、解密方式请勿公开张贴或打包成「资源站」——上游一旦封禁，所有人都没法再用。
- **不要商业化**：禁止打包出售、接入广告／会员／付费点播，或作为收费服务的一部分分发（详见 [License](#license)）。
- **合理使用**：仅供个人学习、研究与自用；请在 24 小时内删除相关资源，并支持正版。
- **遵守当地法律**：使用者应自行判断并承担合规责任。

## 视频源插件开发

编写、校验、打包和分发 HGhubX v1 视频源插件，请从 [HGhubX 视频源插件开发指南](docs/source-plugins/README.md) 开始：

- [插件方法参考](docs/source-plugins/methods.md)：首页、搜索、详情、播放与扩展方法契约
- [包格式与宿主接口](docs/source-plugins/host.md)：清单校验、网络分流、QuickJS 沙箱接口与自签规则
- [v1 类型声明](sdk/source-plugin/v1/index.d.ts) 与 [离线示例源](examples/sources/demo-offline/)：本地类型提示与可复制模板

## 工程入口

开发者和 coding agent 先读 [`AGENTS.md`](AGENTS.md)，再按 [`docs/subsystems/`](docs/subsystems/README.md) 找到要修改的子系统；当前行为、验证命令和变更协议都以这两处为准。`make check` 是本地统一检查入口，GitHub Actions 是合并门禁和验证记录。

项目目录与依赖关系见 [`docs/architecture.md`](docs/architecture.md)：

| 目录 | 内容 |
| --- | --- |
| `src/app/` | 应用装配、页面栈、窗口壳与启动门 |
| `src/features/` | 首页与 Feed、播放、账号、分类、发现、图文、搜索、设置 |
| `src/tv/` | 独立 Android TV 版界面、遥控器焦点与本地搜索片库 |
| `src/shared/` | IPC、共享状态、存储、自动选线、诊断与跨功能 UI |
| `src/styles/`、`src/index.css` | 统一样式入口与样式文件 |
| `src-tauri/src/` | Rust 的 API、网络、媒体、线路、视频源沙箱与平台实现 |
| `sdk/`、`examples/sources/` | 视频源插件 v1 类型声明与离线示例源 |

<details>
<summary>升级与环境变量兼容</summary>

- 本地收藏、观看记录、偏好、切集迁移标记和主题使用 `hghubx_*` 存储键。首次启动时，当前 WebView 存储中的旧 `hghub_*` 数据会迁移到新键；已有新数据优先，确认写入成功后才清理对应旧键。写入失败时保留并读取旧数据，下次启动重试。此迁移针对同一存储空间，不会跨应用标识或跨浏览器配置目录读取其他安装的数据。
- 环境变量统一使用 `HGHUBX_PROXY`、`HGHUBX_STRICT`、`HGHUBX_TEST_COVER_URL`、`HGHUBX_TEST_MEDIA_URL` 和 `HGHUBX_TEST_MEDIA_OUTPUT`。旧 `HGHUB_*` 名称继续兼容；新变量未设置时才回退旧变量，显式设置的新值（包括空值）优先。安全模式的命令行参数仍优先于环境变量。
- 网络诊断中的显式代理字段统一为 `HGHUBX_PROXY`，展示兼容读取后的有效值并保持脱敏。

</details>

## License

本项目自 `v1.1.0` 起采用 [PolyForm Noncommercial License 1.0.0](LICENSE) —— **仅限非商业用途**。

- **允许**：个人学习、研究、自用、爱好项目，以及在非营利组织内部使用；可以自由修改、二次开发。
- **禁止**：任何商业用途，包括但不限于打包出售、接入付费／会员／广告变现、作为收费服务或商业产品的一部分分发。
- **保留声明**：分发本项目或其修改版时，必须附带本许可证全文（或上面的链接）以及 `Required Notice` 声明行。
