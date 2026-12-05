# 构建与发布

## 责任与边界

构建子系统负责前端打包、Tauri 桌面/移动构建、CI 门禁、版本字段同步、平台产物命名和 release
workflow。它不负责产品功能；发布是维护者/CI 的动作，agent 不在本地 tag、签名或上传 Release。

平台签名密钥与发布通知凭据只在 GitHub Actions secrets 中存在（Android keystore `ANDROID_KEY_*`、桌面更新私钥 `TAURI_SIGNING_PRIVATE_KEY`、官方语言包签名私钥 `I18N_PACKS_SIGNING_PRIVATE_KEY`、Telegram 通知 `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`），不应进入仓库或本机脚本输出；iOS 未签名包与 macOS ad-hoc 签名无需私钥。

## 事实来源

- 前端脚本与版本：[`package.json`](../../package.json)、[`vite.config.ts`](../../vite.config.ts)、
  [`tsconfig.json`](../../tsconfig.json)、[`tsconfig.node.json`](../../tsconfig.node.json)、
  [`tsconfig.tests.json`](../../tsconfig.tests.json)。
- Tauri 配置：[`src-tauri/tauri.conf.json`](../../src-tauri/tauri.conf.json) 的
  `beforeBuildCommand`、`bundle`、`bundle.android.versionCode`；
  [`tauri.macos.conf.json`](../../src-tauri/tauri.macos.conf.json)、
  [`tauri.linux.conf.json`](../../src-tauri/tauri.linux.conf.json)、
  [`tauri.ios.conf.json`](../../src-tauri/tauri.ios.conf.json)、
  [`Info.ios.plist`](../../src-tauri/Info.ios.plist)（`127.0.0.1` HTTP 例外与 `NSAllowsLocalNetworking`、相机与本地网络权限描述、`hghubx://` 深链）、
  [`tauri.tv.conf.json`](../../src-tauri/tauri.tv.conf.json)。
- Rust 版本与构建瘦身：[`src-tauri/Cargo.toml`](../../src-tauri/Cargo.toml) 的 `[package].version`、
  `custom-protocol` feature、`opt-level = "z"`、`reqwest` 精简为 `gzip`（移除 `brotli`/`charset`）及复用 `ring::digest::SHA256`（移除运行期 `sha2`）；[`src-tauri/Cargo.lock`](../../src-tauri/Cargo.lock) 的 `hghubx` 包。
- CI 与 CD 拆分工作流（+ 公共 Composite Actions 与测试预览合成）：
  - 公共环境动作：`.github/actions/setup-node-pnpm`、`.github/actions/install-webkitgtk`、`.github/actions/setup-ffmpeg-chrome`、`.github/actions/setup-android-sdk`、`.github/actions/setup-ios-project`，供 `ci.yml`、`release.yml`、`tv.yml`、`tv-release.yml`、`test-preview.yml` 5 个工作流统一复用。
  - 标准版 CI：[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)（名称 `CI`），负责标准版日常校验（`changes`、`frontend`、`rust`、`smoke`、`playback` 矩阵）以及每周定时／手动 `mode=audit` 的依赖安全审计（`audit` job，运行 `pnpm audit --audit-level=high` 与 `cargo audit --file src-tauri/Cargo.lock`，不阻塞日常 PR）；纯文档或纯语言包变更（`docs/**`、`*.md`、`i18n/**`，由 `changes` 输出 `non_app_only`）仅运行 `frontend`（含 `check-i18n`、`check-i18n-packs`、文档链接、纯壳与预算检查），跳过 `rust`/`smoke`/`playback`。
  - 语言包 PR 门禁：[`.github/workflows/i18n-packs-check.yml`](../../.github/workflows/i18n-packs-check.yml)（名称 `i18n Packs Check`，权限仅 `contents: read`，不设 `paths:` 过滤以免未来开启分支保护时挂起非翻译 PR），对触及 `i18n/packs/**` 的 PR 实施三层不可信隔离：层 1 仅靠 `git diff --name-only` 阻断夹带 `i18n/packs/<locale>.json` 之外路径或触碰官方基准模板 `i18n/packs/zh-CN.json` 的外部翻译 PR（维护者或 `i18n-infra` 标签基建 PR 例外；当维护者／`i18n-infra` PR 同时修改 `src/` 或 `i18n/packs/zh-CN.json` 时交由 `CI / Frontend build` 基于 PR head 最新语义键与模板统一校验）；层 2 仅检出受信任 `github.base_ref` 安装依赖并经 `git show` 导出待检语言包至临时目录，绝不执行 PR 分支代码或锁文件；层 3 调用 [`scripts/check-i18n-packs.mjs`](../../scripts/check-i18n-packs.mjs)（输出维护者 30 秒审阅卡到 `GITHUB_STEP_SUMMARY`）与 [`scripts/check-shell-purity.mjs`](../../scripts/check-shell-purity.mjs)。
  - 语言包滚动发布：[`.github/workflows/i18n-packs-publish.yml`](../../.github/workflows/i18n-packs-publish.yml)（名称 `Publish i18n Packs`，`environment: i18n-packs-publish`，权限 `contents: write`），在 `main` 合并语言包／前端文案改动或手动 `workflow_dispatch`（支持 `force: true`）时调用 [`scripts/build-i18n-registry.mjs`](../../scripts/build-i18n-registry.mjs) 构建 v2 语义键产物——内容寻址 `<locale>.v2.<sha8>.json`（跳过基准模板 `zh-CN.json`）、`registry.v2.json`（`hghubx-i18n-registry/v2`）、可选 Ed25519 签名 `registry.v2.json.sig`、`template.v2.json`（附简中基准与英文参考）与 `SHA256SUMS.v2.txt`；规范化摘要未变化时跳过上传；滚动更新预发布 Release `i18n-packs`（`--prerelease --latest=false`，首次创建后永不移动 Git tag），强制先上传不可变 v2 包文件再更新 `registry.v2.json(.sig)`，并仅按 ≥ 24 小时 TTL 清理过期 v2 旧哈希资产（不触碰共存的历史 v1 资产以保障旧客户端平滑兼容）。
  - 标准版 CD：[`.github/workflows/release.yml`](../../.github/workflows/release.yml)（名称 `Release`），先执行 `preflight`（版本号格式、`check-i18n`、`check-doc-links` 与发布说明提示），再并行执行 6 平台构建（`windows`、`android`、`macos`、`ios`、`linux`、`harmonyos`），按需执行 `verify-desktop-update` / `sign-desktop-update` 桌面更新签名校验，最后进入 `release`（具备 `contents: write`、`id-token: write`、`attestations: write` 权限，产出并自检 `SHA256SUMS.txt` 并经 `actions/attest-build-provenance` 生成 SLSA 构建溯源证明）。
  - TV 版 CI：[`.github/workflows/tv.yml`](../../.github/workflows/tv.yml)（名称 `TV CI`），负责 TV 版按路径过滤的构建、遥控器验收与 TV 回归检查（`acceptance`，依次运行 `scripts/test-tv-remote.mjs` 与 `scripts/test-tv-fixes.mjs`）。
  - TV 版 CD：[`.github/workflows/tv-release.yml`](../../.github/workflows/tv-release.yml)（名称 `TV Release`），先执行 `preflight` 校验 TV 版本号/字典/文档，再执行 `package` 与 `release`（产出并自检 `SHA256SUMS.txt` 与 SLSA 构建溯源证明，`--latest=false` 不抢占仓库 `Latest` 徽章）。
  - 测试预览：[`.github/workflows/sync-test-branch.yml`](../../.github/workflows/sync-test-branch.yml)（名称 `Sync Test Branch`）、[`.github/workflows/test-preview.yml`](../../.github/workflows/test-preview.yml)（名称 `Test Preview`）与 [`scripts/sync-test-branch.mjs`](../../scripts/sync-test-branch.mjs)。`Sync Test Branch` 拆分为 `label-gate`（按 PR 独立并发组处理 `test` 标签继承/撤销，仅面向 `base=main` 且含应用改动的非草稿 PR；仓库所有者移除单条 PR 标签不连坐历史 PR，人工移除后 `synchronize` 不再自动贴回，外部作者撤销先全量分页收集再清理）与 `sync-test`（全局串行合并可信 PR 到 `test` 分支，拦截外部 PR 修改 `.github/`、`src-tauri/build.rs`、`vite.config.ts` 及非测试脚本；仅在文档、`*.md`、`sdk/`、`scripts/test-*.mjs`、`.github/workflows/` 或 `package.json` 无冲突字段/`test:*` 脚本发生冲突时自动解决并保留业务代码，真实代码冲突在说明中列出冲突文件；树未变时原地刷新 `test-pre` 的 PR 合并/跳过清单；全部测试 PR 撤回导致 `test-pre` 落后 `main` 时触发重建）。`Test Preview` 通过 `workflow_run` 异步承接 7 平台（Windows、Android、Android TV、macOS、iOS、Linux、HarmonyOS）无密钥隔离编译与独立干净运行器 JDK 17 APK 签名；所有预览构建禁用共享 `main` pnpm 缓存并使用独立 `preview-` 前缀的 Rust/APT/OHOS 缓存键以与正式发布隔离，`workflow_run` 触发下仅只读恢复缓存而不扩权写入（手动 `workflow_dispatch` 保留缓存写入）。全量发布同步更新 `refs/tags/test-pre`、`--target` 与缺失平台说明；手动单平台重编锁定当前 `refs/tags/test-pre` 对应提交，仅替换该平台资产与对应旧版本残留，不移动标签或覆盖全量说明，并在补传 iOS／HarmonyOS 后自动清理对应缺失提示。`Test Preview` 将 `concurrency` 下沉至各平台构建 job（`cancel-in-progress: true`）与发布 job（`cancel-in-progress: false`）；`sync-test-branch.mjs` 比对 `refs/tags/test-pre` 树及活跃全量构建 job，忽略单平台手动重编与空跑，在不打断真实运行中构建的前提下自动补建未发布的 `test` 提交。
  - 发布通知：[`.github/workflows/telegram-release.yml`](../../.github/workflows/telegram-release.yml)（名称 `发布到 Telegram 群`，显式声明最小权限 `contents: read` 与 15 分钟超时），内置非预发布与 `v*`／`tv-v*` 正式标签守卫（自动跳过 `i18n-packs` 等预发布或非语义化应用标签，防误群发 `.json`），在正式 Release 发布后或手动触发时读取 `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`，裁剪说明中的 `## 验证` 段并上传 ≤50 MB 的 Release 资产。
- 安全与贡献规范：[`SECURITY.md`](../../SECURITY.md)（安全支持版本、私密漏洞报告渠道、核心信任边界、语言包五层防护与 `SHA256SUMS.txt`／SLSA 产物校验说明）、[`CONTRIBUTING.md`](../../CONTRIBUTING.md)（本地开发与门禁命令、语言包翻译入口、提交流程与核心不可协商红线）、[`.github/CODEOWNERS`](../../.github/CODEOWNERS)（`/i18n/ @zxsos`）。
- 版本/纯壳/预算/更新门禁：[`scripts/set-version.mjs`](../../scripts/set-version.mjs)（支持 `--target standard|tv`）、
  [`scripts/check-version-sync.mjs`](../../scripts/check-version-sync.mjs)（支持 `--target all|standard|tv`）、
  [`scripts/check-i18n.mjs`](../../scripts/check-i18n.mjs)（覆盖标准版与 `src/tv/` 全部 `tr()`/`N_()` 语义键提取，强校验与统一基准模板 `i18n/packs/zh-CN.json` 1:1 对齐及 `zh-TW`/`en` 占位符一致；`zh-TW`/`en` 缺词仅输出非阻断告警）、
  [`scripts/check-i18n-packs.mjs`](../../scripts/check-i18n-packs.mjs)（`i18n/packs/*.json` Schema、防投毒／换皮与覆盖率门禁 + 维护者审阅卡）、
  [`scripts/i18n-pack.mjs`](../../scripts/i18n-pack.mjs)（译者零 Rust 本地 CLI：`pnpm i18n:init|sync|apply|format|check|preview`）、
  [`scripts/build-i18n-registry.mjs`](../../scripts/build-i18n-registry.mjs)（官方语言包产物构建、`--keygen` 与 Ed25519 签名）、
  [`scripts/check-doc-links.mjs`](../../scripts/check-doc-links.mjs)（含 `i18n/` 文档）、
  [`scripts/check-shell-purity.mjs`](../../scripts/check-shell-purity.mjs)（含 `i18n/` 扫描）、
  [`scripts/check-apple-workflows.mjs`](../../scripts/check-apple-workflows.mjs)、
  [`scripts/check-size-budgets.mjs`](../../scripts/check-size-budgets.mjs)、
  [`tools/size-budgets.json`](../../tools/size-budgets.json)、
  [`scripts/desktop-updater-release.mjs`](../../scripts/desktop-updater-release.mjs)、
  [`scripts/pack-source.mjs`](../../scripts/pack-source.mjs)（视频源插件打包与 Ed25519 签名工具）。
- iOS/TV/HarmonyOS 打包：[`scripts/select-xcode-27.sh`](../../scripts/select-xcode-27.sh)、[`scripts/build-ios-unsigned.sh`](../../scripts/build-ios-unsigned.sh)、
  [`scripts/build-android-tv.mjs`](../../scripts/build-android-tv.mjs)（含 `--android-init` / `--android-build` 临时覆盖与自动清理）、
  [`scripts/patch-android-tv.mjs`](../../scripts/patch-android-tv.mjs)、
  [`scripts/patch-ohos-cargo.mjs`](../../scripts/patch-ohos-cargo.mjs) 与 [`scripts/patch-ohos-project.mjs`](../../scripts/patch-ohos-project.mjs)（仅在 HarmonyOS CI job 临时切换 OpenHarmony Tauri 依赖、能力配置并注入分享桥接）；图标/启动屏：
  `generate-ios-icons.mjs`、`sync-ios-icons.mjs`、`patch-ios-splash.mjs`、
  `sync-android-icons.mjs`（同步 `src-tauri/icons/android/` 含 Android 13+ Material You 单色自适应图层 `drawable/ic_launcher_monochrome.xml` 与 `mipmap-anydpi-v26/ic_launcher*.xml`）、`patch-android-splash.mjs`。
- 本地入口：[`Makefile`](../../Makefile) 的 `check`、`test-rust`、`test-web`、`test-tv`、`test-smoke`、
  `i18n`、`docs`、`budget`、`release-check`、`purity`、`workflows`。

## 主运行时路径

1. 安装依赖用 `pnpm install --frozen-lockfile`（CI 全部如此）。`pnpm build` 执行
   `tsc --noEmit`、`tsc --project tsconfig.node.json`、`tsc --project tsconfig.tests.json`、`vite build`；`vite.config.ts` 标准版从
   `package.json`、TV 版（`VITE_APP_EDITION=tv`）从 `src-tauri/tauri.tv.conf.json` 注入 `__APP_VERSION__`，避免界面版本写死；Rust 诊断日志（`playback_log.rs`、`net_diag.rs`）支持在 TV 编译期通过 `HGHUBX_APP_VERSION` 覆盖 `CARGO_PKG_VERSION`，避免前后端日志版本分裂。
   Vite 构建目标是 `["chrome66","safari14.1"]`（CSS 目标 `chrome66/safari13`，Worker 格式
   `iife` 以兼容无 module worker 的 Chromium 66–79），`cssCodeSplit:false`、`cssMinify:false`、
   `sourcemap:false`（`frontendDist: "../dist"` 会将构建目录全量打包进各平台安装包且不剥离 `.map` 文件，保持 `sourcemap: false` 以避免源码映射泄露与体积膨胀）；
   并通过别名将 `hls.js` 映射到轻量构建 `hls.js/dist/hls.light.mjs`，配合 `balanceVolume.ts` 去静态导入以延迟加载播放块。
   `scripts/legacy-css.ts`（enforce:post）在 generateBundle 阶段对汇总后的 CSS 做旧引擎回退
   （dvh、color-mix、cascade layers）、追加 `src/styles/legacy-webview.css` 并用 lightningcss
   压缩。Tailwind 插件以 `optimize:false` 运行，避免其内置优化先吃掉需要降级的语法。TV 构建脚本
   `build-android-tv.mjs` 复用同一 `pnpm build`，自动获得同一条兼容链，且本地 `pnpm android:tv:init` /
   `pnpm android:tv:build` 会在执行前后自动覆盖并清理 `.gitignore` 中的临时 `src-tauri/tauri.android.conf.json`。
2. Tauri 构建的 `beforeBuildCommand` 在 Vite 构建后跑图标生成/同步和 Android 启动屏/体积优化补丁
   （`patch-android-splash.mjs` 同时写入 `proguard-hghubx.pro` keep 规则与 `build.gradle.kts` 的 `resourceConfigurations`、`isShrinkResources = true`、`useLegacyPackaging = true` 与 `META-INF` 排除；iOS 启动屏补丁由 `scripts/build-ios-unsigned.sh` 执行），再打包 `dist`。桌面入口为
   `pnpm tauri build`；开发为 `pnpm tauri dev`。
3. `make check` 等价于 `test-rust` + `test-web` + `i18n` + `docs` + `budget` + `release-check` + `purity` + `workflows`：
   `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check -l`（告警模式，不阻断）、
   `cargo check --manifest-path src-tauri/Cargo.toml --all-targets`、
   `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets`、
   `cargo test --manifest-path src-tauri/Cargo.toml --lib`、
   `pnpm exec tsc -p sdk/source-plugin/v1/tsconfig.json`、`pnpm build`、
   `node scripts/check-i18n.mjs`、`node scripts/check-doc-links.mjs`、
   `node scripts/check-size-budgets.mjs`、`node scripts/check-version-sync.mjs`、
   `node scripts/check-shell-purity.mjs`、`node scripts/check-apple-workflows.mjs`。它**不包含**
   `pnpm test:smoke` 与 TV 验收；smoke 由 CI 的独立 job 和 `make test-smoke` 执行。
4. 标准版 CI 日常校验（`ci.yml`，`pull_request`、推送 `main`、每周一 `03:00 UTC` 定时审计或手动 `mode=ci|playback|audit`）：
   - `frontend`：Node 22、pnpm 12、版本字段检查（同时校验标准版与 TV 版）、i18n 源键与官方包检查（`check-i18n.mjs`，官方包缺词仅作非阻断告警）、语言包静态安全与覆盖率检查（`check-i18n-packs.mjs --no-summary`）、文档链接、纯壳边界守卫（`check-shell-purity.mjs`，覆盖 `i18n/`）、Apple 工作流与 Xcode 27 选择器检查（`check-apple-workflows.mjs`）、标准版 `pnpm build`、源插件 SDK 类型声明检查（`pnpm exec tsc -p sdk/source-plugin/v1/tsconfig.json`）、尺寸预算。
   - `rust`：Linux 系统依赖、`cargo fmt -- --check -l`（普通日志提示模式，不发 PR `::warning::` 注解，避免在独立格式化与预算重算 PR 前误阻断历史紧凑排版文件）、`cargo check --all-targets`、`cargo clippy --all-targets`（默认告警模式保留 `clippy::correctness` deny）、`cargo test --lib`。
   - `smoke`：安装 Chromium，以 `matrix.shard`（`1/3`、`2/3`、`3/3`，`fail-fast: false`）并行轮转运行 `pnpm test:smoke --shard "${{ matrix.shard }}"`（覆盖 `test-error-boundary.mjs`、`test-ui-resilience.mjs` 等全部离线浏览器常驻回归；本地无参 `pnpm test:smoke` 仍运行全量）。
   - `playback`：优先使用运行器的 FFmpeg 和浏览器；需要安装 FFmpeg 时沿用维护者指定的清华源
     `https://mirrors.tuna.tsinghua.edu.cn/ubuntu/`，失败不自动换源。单次工作流并行执行 `core` 与 `extended`
     （覆盖 `seek,legacy,lifecycle,gesture,fullscreen-identity,proxy,portrait-fit,ambient,post-flicker,episode-toast,balance-volume,ios-native,recovery,review`）；
     `review` 场景运行 `scripts/test-round-review.mjs`（搜索返回键与网络设置检查）；账号同步/批量取消收藏
     回归 `scripts/test-account-sync-empty-state.mjs` 在 smoke 的 `account-sync` 套件中运行，不在 `review` 中重复执行。
     手动 `mode=playback` 可只跑播放诊断或指定 `scenarios` 子集（如 `pnpm test:playback --scenarios review`）。
   - `audit`：仅在每周定时（`schedule`）或手动 `mode=audit` 运行，执行 `pnpm audit --audit-level=high` 与 `cargo audit --file src-tauri/Cargo.lock`（缓存 `cargo-audit`），不阻塞日常 PR。
5. 标准版 CD 打包与发布（`release.yml`，推送 `v*` tag 或手动触发）：在分支上手动运行且 `tag` 留空时，
   只构建所选范围（如 `platforms=ios` 仅验证未签名 ipa），不发布 GitHub Release。各平台构建 job 先跑
   `node scripts/set-version.mjs "$V"`：同步 `package.json`、`tauri.conf.json`（含
   `bundle.android.versionCode`）、`Cargo.toml` 和 `Cargo.lock` 的 `hghubx` 版本。
   `versionCode = major*1_000_000 + minor*1_000 + patch`，minor/patch 超过 999 会报错。
6. 平台产物：
   - Windows：NSIS 安装包 + `HGhubX_<version>_x64_portable.zip`。
   - Android 标准版：`android` job 执行 `pnpm tauri android build --apk --split-per-abi`
     （正式发布编 `aarch64 armv7 x86_64`，`quick` 编 `aarch64 armv7`，显式 `android-arm64` 仅编 `aarch64`），
     按 ABI 产出并用 secrets 中的 keystore `apksigner` 签名，文件名为 `HGhubX_<version>_<abi>.apk`；
     随后 `aapt2 dump badging` 打印实际 `versionCode`。
   - macOS：运行在 `macos-latest` 镜像；`quick` 只编 arm64，正式发布编 universal，产物 `HGhubX_<version>_universal.dmg`
     （quick 为 `_arm64.dmg`），ad-hoc 签名。
   - iOS：运行在 `xcode-27` 镜像，通过 [`scripts/select-xcode-27.sh`](../../scripts/select-xcode-27.sh) 自动匹配最新 `Xcode 27.x`（兼容补丁号、`beta`、`RC`、连字符命名及单 `Xcode.app` 的 `PlistBuddy` 版本回退），在未找到 `Xcode 27.x` 或 `xcodebuild -showsdks` 缺少 `iphoneos27` SDK 时立即失败（仅检测到 `iphoneos27.0` 时发出告警）；随后执行 `pnpm tauri ios init --ci`，用 PlistBuddy 补横竖屏与相机权限（同时由 `Info.ios.plist` 提供本地网络权限与 `hghubx://` 深链），再跑
     `scripts/build-ios-unsigned.sh <version>`；Xcode `CODE_SIGNING_ALLOWED=NO` 编译后执行 `xattr -cr`、`codesign --force --deep --sign - --timestamp=none`、`otool -l` 校验 `LC_CODE_SIGNATURE` 并以 `zip -qrX` 产出 `HGhubX_<version>_ios.ipa`，同时打印打包后 `Info.plist` 的 `DTSDKName`/`DTXcode` 以便核验。
   - Linux：`pnpm tauri build` 按 `src-tauri/tauri.linux.conf.json` 同时产出 deb 与 rpm，文件名 `HGhubX_<version>_amd64.deb` 与 `HGhubX_<version>_x86_64.rpm`。
   - HarmonyOS：`harmonyos` job 先执行 `node scripts/patch-ohos-cargo.mjs`（仅在 CI 临时切换 `richerfu/tauri` `feat-openharmony` 依赖、剥离桌面端 `deep-link`／`single-instance`／`updater` 与 `core:app:allow-exit` 权限）、`cargo tauri ohos init --ci` 与 `node scripts/patch-ohos-project.mjs`（注入 `ShareBridgePlugin` 分享桥接），再通过 OpenHarmony SDK 与 `cargo tauri ohos build --target aarch64`（若仅产出 `libhghubx_lib.so` 未产出 `.hap`，回退 `ohpm install` + `hvigorw assembleHap`）产出未签名包 `HGhubX_<version>_ohos_arm64_unsigned.hap`。
7. 标准版 `release` job（`release.yml`）依赖 `preflight`、六个标准版平台构建 job（不含 TV）以及 `sign-desktop-update`，在 `!cancelled()` 且
   `windows`、`android`、`macos`、`linux` 全部成功（`ios` 与 `harmonyos` 允许成功或失败）、且桌面更新处于发布签名模式时 `sign-desktop-update` 成功时执行；发布条件是 `v*` tag ref，
   或手动触发且 `tag` 非空、`platforms=all`、`quick=false`、`verify_desktop_updater=false`。它下载已有 artifact，生成并执行 `sha256sum -c SHA256SUMS.txt` 校验清单，在主仓库（`zxsos/HGhubX`）调用 `actions/attest-build-provenance` 为全部产物产出 SLSA 构建溯源证明，再用
   `softprops/action-gh-release` 上传 `artifacts/*`（含 `SHA256SUMS.txt`）；如果存在 `docs/release-notes/<tag>.md` 就作为正文，
   否则开启 `generate_release_notes` 自动生成说明。
   正文格式以 `docs/release-notes/TEMPLATE.md` 与 AGENTS.md「Release 描述格式」为准：维护者发布前
   按模板写 `docs/release-notes/<tag>.md`；自动生成说明只是缺文件时的兜底。
8. TV 子项目独立 CI / CD 工作流（`tv.yml` + `tv-release.yml`）：
   - `tv.yml`（`TV CI`）：在 `pull_request` / 推送 `main` 且 TV 专属或共享依赖路径变化时（或手动触发）执行
     `node scripts/check-version-sync.mjs --target tv`、`VITE_APP_EDITION=tv pnpm build`、
     `node scripts/test-tv-remote.mjs` 与 `node scripts/test-tv-fixes.mjs`（本地可用 `pnpm test:tv-fixes` 单独运行 7 场景 TV 回归）。
   - `tv-release.yml`（`TV Release`）的 `package`：在推送 `tv-v*` tag 或手动触发时执行 `node scripts/set-version.mjs --target tv "$V"`
     并注入 `HGHUBX_APP_VERSION="$V"`，复制 `src-tauri/tauri.tv.conf.json` 到 `src-tauri/tauri.android.conf.json`、
     执行 `pnpm tauri android init --ci` 与按 ABI 分包编译，继续使用 `ANDROID_KEY_*` 签名（保障存量 `com.hghubx.tv`
     覆盖升级连续性），产出 `HGhubX-TV_<version>_<abi>.apk` 并由 `aapt2` 复核。
   - `tv-release.yml` 的 `release`：在 `tv-v*` tag（或手动触发且 `tag` 非空、`quick=false`）且 `package` 成功时，
     生成并自检 `SHA256SUMS.txt` 校验清单，在主仓库调用 `actions/attest-build-provenance` 生成 SLSA Provenance 证明，读取 `docs/release-notes/tv/<tag>.md`（模板见 [`docs/release-notes/tv/TEMPLATE.md`](../release-notes/tv/TEMPLATE.md)），
     以 `--latest=false` 发布独立 TV GitHub Release（不抢占仓库 `Latest` 徽章；仅当去掉 `tv-v` 前缀后含 `-` 或显式勾选
     `prerelease` 时标为 Pre-release）。TV 客户端通过 `check_update(edition="tv")` 读取该 Release 资产摘要与大小，
     校验 SHA-256 后由系统安装器覆盖升级。

## 客户端更新

- 标准版与 TV 版分别检查自己的正式发布。标准版在用户同意使用协议后检查，不依赖登录或导入视频源；
  TV 在协议、启动解锁和片库状态就绪后检查。两端启动延迟 3 秒，只在界面可见时发起，成功后间隔
  6 小时、失败后间隔 15 分钟；恢复前台仅在到期时检查。自动与手动检查共享同一正在进行的请求。
  自动检查失败不弹窗；发现新版本后在「设置」入口显示提示，不会自行下载、切换页面或打断播放。
  调度见 [`updateSchedule.ts`](../../src/shared/lib/updateSchedule.ts)。
- 标准 Android 点「下载并安装」后，按本机 ABI 下载仓库正式 APK，校验通过后交给 Android 安装器。
  TV 在「设置 → 关于」保留「一键更新」与自身的 APK 下载策略。用户须在系统安装界面确认覆盖，
  无安装权限时先走系统授权。更新不使用 `test-pre`，TV Release 不抢占标准版 `Latest`。
- Windows NSIS 安装版、macOS 应用及 Linux `.deb`／`.rpm` 在新版提供正式更新清单且本机支持时，
  可点「下载并安装」。只下载与当前安装方式、架构匹配的签名包，安装前校验签名及其绑定的版本。
  Windows 由安装程序接管，macOS／Linux 安装完成后提示重启。没有签名清单、没有内置公钥或无法确认
  安装方式时，仍打开官方发布页；Windows 便携版、iOS／HarmonyOS 自签包沿用原来的下载流程。
  更新弹窗始终提供「重新检查」入口；所选版本已被更新的正式版替代时明确提示，不自动安装其他版本。
  旧版首次接入桌面更新能力需手动覆盖安装一次。

### 桌面更新签名

- 正式更新公钥用仓库 Actions 变量 `TAURI_UPDATER_PUBLIC_KEY` 配置并编入正式桌面安装包。
  正式签名私钥 `TAURI_SIGNING_PRIVATE_KEY` 及可选的 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
  放在 `desktop-updater-release` 环境的 secrets；该环境应限制为受保护的正式发版来源，私钥需离线备份。
  只在获准的标准版正式发布流程签名；未设置公钥时不启用应用内更新，设置公钥后签名或清单失败不得发布。
- 发布仍保留 Windows 安装包和便携包、macOS DMG、Linux `.deb`／`.rpm`。正式签名另上传 macOS
  应用更新归档、各安装格式的签名和 `latest.json`；清单按安装格式与架构匹配，同一标准版标签同时覆盖
  Windows x64 NSIS、macOS Intel／Apple 芯片、Linux x64 DEB／RPM。TV 与 `test-pre` 不参与。打包和
  签名分离，清单由 [`desktop-updater-release.mjs`](../../scripts/desktop-updater-release.mjs) 生成。
- 验证用 Actions 的 `release.yml`，选 `platforms=desktop`、`verify_desktop_updater=true`，
  `quick=false` 且 `tag` 留空。验证任务使用临时签名密钥，只上传 Actions 产物，不发布、不使用正式签名密钥。
  打包和签名验证不等于实机覆盖验证。

### 官方语言包发布与 Ed25519 签名配置

- **滚动预发布通道（`i18n-packs`）**：[`i18n-packs-publish.yml`](../../.github/workflows/i18n-packs-publish.yml) 在 `environment: i18n-packs-publish` 下维护独立的滚动预发布 GitHub Release `i18n-packs`（`--prerelease --latest=false`，不抢占标准版 `Latest` 徽章，也被 `telegram-release.yml` 非预发布 `v*`/`tv-v*` 守卫排除）。首次创建后永不强推或移动 `i18n-packs` Git tag；每次变更严格**先上传不可变内容寻址包 `<locale>.<sha8>.json`**（与 Git 内 `i18n/packs/<locale>.json` 字节 1:1 一致），再原子覆盖 `registry.json`（及可选 `registry.json.sig`）、`template.json` 与 `SHA256SUMS.txt`；被替换的旧哈希资产保留至少 24 小时后按 TTL 自动清理，客户端遇 404 时会自动强刷一次目录并重试。
- **官方包缺词门禁策略（发版仅告警）**：[`scripts/check-i18n.mjs`](../../scripts/check-i18n.mjs) 校验源码 `tr()`/`N_()` 键提取与官方包 `i18n/packs/{zh-TW,en}.json` 的语法和占位符等价性；官方包缺失词条仅输出非阻断告警提示（发版仅告警），运行期缺失词条自动平滑回退至内置简体中文源键，而占位符失配、重复键、Schema 非法或安全扫描违规仍强制阻断。
- **维护者启用 Ed25519 签名步骤**：
  1. 在本地执行 `node scripts/build-i18n-registry.mjs --keygen` 生成专用 Ed25519 密钥对（默认 `keyId` 为 `k1`，可通过仓库变量 `I18N_PACKS_SIGNING_KEY_ID` 轮换）；
  2. 将输出的公钥元组 `("k1", "<base64url-32-byte-public-key>")` 提交至 [`src-tauri/src/i18n_packs/verify.rs`](../../src-tauri/src/i18n_packs/verify.rs) 的 `TRUSTED_KEYS`；
  3. 将生成的 PKCS#8 私钥 PEM 仅存入 GitHub Environment `i18n-packs-publish` 的 secret `I18N_PACKS_SIGNING_PRIVATE_KEY`（须离线备份，严禁入仓）；
  4. 在 GitHub Actions 手动运行 `Publish i18n Packs`（`workflow_dispatch`）并勾选 `force=true`，签出并上传 `registry.json.sig`。
- **双轨引导期安全策略（`TRUSTED_KEYS` 为空时）**：当客户端内置 `TRUSTED_KEYS` 为空、尚未启用 Ed25519 签名时，[`src-tauri/src/i18n_packs/net.rs`](../../src-tauri/src/i18n_packs/net.rs) 自动运行于严格双轨模式——`registry.json` **只直连官方 `github.com`**（含 DoH 回退与仅放行 `release-assets.githubusercontent.com`／`objects.githubusercontent.com` 的逐跳 HTTPS 重定向白名单，绝不经第三方镜像拉取未签名目录），而加速镜像（`gh-proxy.com`、`ghfast.top`）**仅**用于下载已由 `registry.json` 锁定 `fileSha256` 的语言包文件；配置 `TRUSTED_KEYS` 后，客户端允许经镜像拉取 `registry.json` 与 `registry.json.sig`，并强制执行 `ring::signature::ED25519` 验签及单调 `revision` 防回滚校验。

## 状态转换

- 版本：源版本（tag 或 `tauri.conf.json` / `tauri.tv.conf.json`）→ `set-version.mjs` 校验 `major.minor.patch`（支持预发布后缀）→
  标准版写四份文件、TV 版（`--target tv`）写 `src-tauri/tauri.tv.conf.json` → 平台构建。`check-version-sync.mjs` 由 `ci.yml` 的 `frontend` job 调用；
  它要求标准版四处版本字符串一致，并检查标准版与 TV 版 Android `versionCode` 与公式推导值一致。
- Android versionCode：版本号解析 → `major*1e6 + minor*1e3 + patch` → 写入
  `bundle.android.versionCode` → APK 签名 → `aapt2` 复核。
- iOS：`ios init` 生成工程 → 补 plist → 启动 Tauri options server → Xcode release 构建 →
  `CODE_SIGNING_ALLOWED=NO` → `xattr -cr` + ad-hoc `codesign` + `LC_CODE_SIGNATURE` 校验 → `zip -qrX` 打包 Payload → `unzip -tq` 校验 → artifact。
- CI / CD：PR 或推送 `main` 触发 `ci.yml`（`frontend`/`rust`/`smoke`/`playback`，不打包；每周一 `03:00 UTC` 或手动 `mode=audit` 运行 `audit`，手动另支持 `mode=ci|playback`）。
  `v*` tag 触发 `release.yml` 全平台构建；手动打包通过 `release.yml` 的 `platforms`、`quick`、`verify_desktop_updater` 选范围，
  `tag` 留空或开启 `verify_desktop_updater` 时只上传 Actions 产物，不进入发布任务。
- 发布：预检产生唯一的 `release_tag` 与预发布标记 → 构建与签名 → release job 读取同一标签的
  版本说明并创建或更新 GitHub Release。预检先校验版本字符格式，手动标签与触发引用冲突则失败；
  手动运行须明确提供 `v*` 标签、选择全平台并关闭 `quick` 与 `verify_desktop_updater` 才进入发布任务。

## 约束与失败行为

- **CI Ubuntu APT 镜像源固定为清华源**：所有在 Ubuntu 运行器上通过 `apt-get` 安装构建或测试依赖的步骤（`.github/actions/install-webkitgtk`、`.github/actions/setup-ffmpeg-chrome`、`.github/workflows/release.yml` 与 `.github/workflows/test-preview.yml` 的 `harmonyos` job）统一清理 `/etc/apt/sources.list.d` 下除 `ubuntu.sources` 外的第三方源（避免预装第三方源如 `packages.microsoft.com` 403 阻断更新），并将 Ubuntu 软件源固定指向 `https://mirrors.tuna.tsinghua.edu.cn/ubuntu/`，不添加自动换源回退；仅修改临时 CI 运行器的软件源，不影响客户端线路或本机配置。镜像请求失败时记录失败步骤、原始错误、退出状态与 Actions 链接，可在同一镜像重跑，替换镜像前须获维护者明确同意。（历史案例：[CI 44402407330](https://github.com/zxsos/HGhubX/actions/runs/44402407330/job/135148647519) 曾因擅自添加官方源回退被撤销。）
- **GitHub Actions 测试阶段 CI 与 CD 同步并行**：仅限于 GitHub Actions 测试／预览流程（如 `CI` 与 `Sync Test Branch` → `Test Preview`），CI 只是验证项，测试 CD 应与 CI 同步并行执行，不得为节约 Actions 资源把测试 CD 串行卡在 CI 通过之后；若 CD 先通过而 CI 未通过，再按 CI 结论驳回或修复，以缩短测试等待时间。
- **全量校验默认通过 PR 交由 GitHub Actions 执行**：常规全量检查（`make check`、`pnpm test:smoke`、`make test-tv`、`cargo test` 与播放回归）直接提 PR 由 GitHub Actions 承担，不在本地耗时执行全量 check；本地仅按需做轻量定向核验或响应维护者明确要求，验证记录以 Actions 结果及实际已跑命令的字面输出为准。

- 版本字段必须同步：`package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、
  `src-tauri/Cargo.lock` 的 `hghubx`。只改一处会造成“关于页/更新检查/安装包”版本错位。
- `custom-protocol` feature 不能删；Tauri 打 iOS/桌面包会传这个 feature，缺失会导致
  `tauri ios build` 直接报错。
- 尺寸预算按关注点只降不升：`check-size-budgets.mjs` 计非空非注释代码行；`--update` 默认拒绝
  提高预算，必须先搬走关注点。纯文件→目录移动若新增模块/`use` 头，必须在配置中保留
  `previous` 和原因，行为代码不能增加。删注释不能过关。
- Android release 缺 `ANDROID_KEY_BASE64` 必须失败，不能产出未签名包冒充 release；签名后
  必须复核 APK 里的 versionCode。
- iOS 是 unsigned ipa，不能宣称可直接安装/上架；真机安装需要用户自己的签名流程。
- CI 失败不能靠删测试/放宽断言修绿；平台专属测试应 `cfg` 或拆 job，联网测试保持 `#[ignore]`
  并显式运行。
- agent 不执行 `git tag`、不创建 GitHub Release、不上传 secrets/产物；发布由维护者或受保护的
  workflow 完成。

## 验证命令

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test:smoke
pnpm test:error-boundary
pnpm test:ui-resilience
pnpm test:tv-fixes
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check -l
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml --lib
make check
make test-tv
node scripts/check-i18n.mjs
node scripts/check-i18n-packs.mjs --no-summary
node scripts/check-doc-links.mjs
node scripts/check-shell-purity.mjs
node scripts/check-apple-workflows.mjs
node scripts/check-version-sync.mjs
node scripts/check-version-sync.mjs --target tv
```

`make check` 已包含 `cargo fmt -- --check -l`（告警模式）、`cargo clippy --all-targets`、Rust 单元测试、`sdk/source-plugin/v1` 类型声明校验与各项静态门禁，不包含 smoke 与 TV 验收；需要浏览器用例时单独运行 `pnpm test:smoke`（含 `error-boundary`、`ui-resilience`、`account-sync`；各套回归也可单独执行）与 `node scripts/test-tv-remote.mjs`、`pnpm test:tv-fixes`。`pnpm test:playback` 需要
FFmpeg/Chromium，iOS 打包校验通过 `release.yml`／`test-preview.yml`（`platforms=ios`，`tag` 留空）在 macOS runner 执行。
报告里必须写清命令、版本/输入、字面结果和退出状态；没有运行的命令不能写成“已通过”。
