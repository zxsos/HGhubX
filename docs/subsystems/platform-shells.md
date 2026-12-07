# 平台壳

## 责任与边界

平台壳把同一套 React/Rust 业务接到各平台的 WebView、窗口和媒体传输上：iOS 的 WKWebView
安全区与 AVFoundation loopback、macOS 的标题栏与系统代理匹配、Linux 的 WebKitGTK/GStreamer
loopback、Windows 的自定义标题栏与注册表代理判断、Android 的 WebView 自定义协议。它只处理
平台差异，不复制账号、线路或播放状态机。

所有平台差异优先放在 `#[cfg(target_os = ...)]` 模块和 Tauri 平台配置文件里；业务函数不应
在运行时猜测平台，前端只通过 `src/shared/api/api.ts` 的 `platform`/`LOCAL` 常量消费差异。

## 事实来源

- 模块注册与启动：[`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 的 `mod` 列表、
  `media_http_origin`、`trigger_haptic`、`allowed_dev_host`、`allowed_frontend_origin`、`run()` 的
  `on_page_load`/`setup`、`generate_handler!`。
- iOS 布局、方向、沉浸、触觉、冷启动文件打开与音频会话：[`src-tauri/src/ios_layout.rs`](../../src-tauri/src/ios_layout.rs) 的 `apply()`、
  `set_text_interaction_on_webview()`、`set_immersive_on_webview()`、`request_orientation()`（双向横屏掩码 `24`）、`trigger_haptic()`、`install_cold_start_file_open_hook()`、`bind_file_open_app()`、`with_security_scoped_file()`，配套冷启动 `TaoSceneDelegate` 钩子 [`src-tauri/src/ios_file_open.m`](../../src-tauri/src/ios_file_open.m)、`AVAudioSession` 与中断/路由监听桥接 [`src-tauri/src/ios_media_session.rs`](../../src-tauri/src/ios_media_session.rs) / [`src-tauri/src/ios_media_session.m`](../../src-tauri/src/ios_media_session.m)（链接 `AVFoundation`，配合 [`Info.ios.plist`](../../src-tauri/Info.ios.plist) 的 `UIBackgroundModes: ["audio"]`）与 Tauri 命令
  `sync_ios_layout`、`set_immersive`、`trigger_haptic`、`sync_native_media_session`、`clear_native_media_session`（[`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs)）与 `set_orientation`（[`src-tauri/src/api/platform.rs`](../../src-tauri/src/api/platform.rs)）；前端触觉分发在
  [`src/shared/lib/haptics.ts`](../../src/shared/lib/haptics.ts)，HarmonyOS 触觉桥接在
  [`src-tauri/src/ohos_haptic.rs`](../../src-tauri/src/ohos_haptic.rs) 与
  [`scripts/patch-ohos-project.mjs`](../../scripts/patch-ohos-project.mjs)；跨端视口长宽比分档、折叠姿态分栏与 iOS 27 专属悬浮竖栏布局在
  [`src/shared/lib/viewportLayout.ts`](../../src/shared/lib/viewportLayout.ts)（兼容重导出门面 [`src/shared/lib/iosDuo.ts`](../../src/shared/lib/iosDuo.ts)）、
  [`src/styles/viewport-layout.css`](../../src/styles/viewport-layout.css) 与
  [`src/styles/ios-duo.css`](../../src/styles/ios-duo.css)（完整分档矩阵与修改指南见 [viewport-layout.md](viewport-layout.md)）；原生媒体服务：
  [`src-tauri/src/ios_media_http.rs`](../../src-tauri/src/ios_media_http.rs) 的 `origin()`、
  `start()`、`Endpoint`、`parse_request()`、`app_origin()`、`MAX_CONNECTIONS`。
- HarmonyOS 窗口、主题、媒体会话与移动方向/沉浸桥接：[`src-tauri/src/ohos_window.rs`](../../src-tauri/src/ohos_window.rs) 的
  `WindowBridgePlugin`（`hghubx.window`）、`system_theme()`、`set_orientation()`、`set_immersive()`、`set_system_bar_theme()`，[`src-tauri/src/ohos_media.rs`](../../src-tauri/src/ohos_media.rs) 的 `MediaBridgePlugin`（`hghubx.media`）、`sync_media_session()`、`clear_media_session()` 与 `on_main_thread_event("media-action")`，搭配 [`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 的 `system_theme`、`set_system_bar_theme`、`sync_native_media_session`、`clear_native_media_session` 命令与 `on_window_event`（`WindowEvent::ThemeChanged` → `hg:system-theme`），由
  [`scripts/patch-ohos-project.mjs`](../../scripts/patch-ohos-project.mjs) 注入 `WindowBridgePlugin.ets`、`MediaBridgePlugin.ets` 并修补 `EntryAbility.ets` 的 `setColorMode(COLOR_MODE_NOT_SET)`、冷启动系统栏图标色与 `module.json5` 权限/后台模式至
  `entry_mobile` 与 `entry_desktop`；前端统一入口为 [`src/shared/lib/mobileOrientation.ts`](../../src/shared/lib/mobileOrientation.ts)（`setMobileOrientation()`/`setMobileImmersive()`）、[`src/shared/lib/systemTheme.ts`](../../src/shared/lib/systemTheme.ts)（`initSystemTheme()`、`resolveSystemTheme()`、`subscribeSystemTheme()`、`syncNativeSystemBarTheme()`、`claimSystemThemeOwner()`）与 [`src/features/playback/mediaSession.ts`](../../src/features/playback/mediaSession.ts)（`useMediaSession()`）。
- macOS 标题栏：[`src-tauri/src/macos_titlebar.rs`](../../src-tauri/src/macos_titlebar.rs) 的
  `TITLEBAR_HEIGHT`、`measure_buttons()`、`centered_y()`、`create_main_window()`；
  Apple 代理匹配：[`src-tauri/src/apple_proxy.rs`](../../src-tauri/src/apple_proxy.rs) 的
  `routes_target()`。
- Linux 媒体：[`src-tauri/src/linux_http.rs`](../../src-tauri/src/linux_http.rs) 的 `PORT`、
  `ORIGIN`、`start()`、`serve()`、`write_response()`；WebView 代理旁路：
  [`src-tauri/src/linux_webview.rs`](../../src-tauri/src/linux_webview.rs) 的 `configure()`。
- 平台配置：[`src-tauri/tauri.conf.json`](../../src-tauri/tauri.conf.json)、
  [`tauri.ios.conf.json`](../../src-tauri/tauri.ios.conf.json)、
  [`Info.ios.plist`](../../src-tauri/Info.ios.plist)、
  [`Info.macos.plist`](../../src-tauri/Info.macos.plist)、
  [`tauri.linux.conf.json`](../../src-tauri/tauri.linux.conf.json)、
  [`tauri.macos.conf.json`](../../src-tauri/tauri.macos.conf.json)、
  [`tauri.windows.conf.json`](../../src-tauri/tauri.windows.conf.json) 与
  [`updater-guard.nsh`](../../src-tauri/nsis/updater-guard.nsh)；Cargo 的 target 依赖在
  [`src-tauri/Cargo.toml`](../../src-tauri/Cargo.toml)。
- 前端平台判断与本地基址：[`src/shared/api/api.ts`](../../src/shared/api/api.ts) 的 `isIos`、`isAndroid`、
  `isLinux`、`platform`、`LOCAL`；本地媒体地址判定（避免把代理地址再包一层）由
  [`src/features/playback/mediaTransport.ts`](../../src/features/playback/mediaTransport.ts) 的
  `playbackSource()` 承担：按 `${LOCAL}/` 前缀与 `/hls`、`/seg` 路径识别已包装地址；桌面壳：
  [`src/app/shell/DesktopWindowBar.tsx`](../../src/app/shell/DesktopWindowBar.tsx)（独立无状态的 `DesktopWindowBar` 与 `ResizeHandles`，不引入 `store.tsx`/`ui.tsx`/`icons.tsx`，并由 [`src/app/shell/DesktopChrome.tsx`](../../src/app/shell/DesktopChrome.tsx) 重新导出以保持调用方兼容）、[`DesktopChrome.tsx`](../../src/app/shell/DesktopChrome.tsx) 的
  `DesktopTitleBar`/`win-titlebar`、`DesktopRail`，以及 [`src/app/shell/ResizeHandles.tsx`](../../src/app/shell/ResizeHandles.tsx)（`DesktopWindowBar` 与 `ResizeHandles` 同时挂载于桌面端启动协议页与无源引导页）；移动壳见
  [`src/app/App.tsx`](../../src/app/App.tsx) 的 `TabBar`/`MobileShell` 和
  [`src/shared/ui/ios/`](../../src/shared/ui/ios/)。
- 运行期错误边界、全局诊断与壳级交互守卫：[`src/shared/ui/ErrorBoundary.tsx`](../../src/shared/ui/ErrorBoundary.tsx)、
  [`src/tv/TvErrorBoundary.tsx`](../../src/tv/TvErrorBoundary.tsx)、
  [`src/shared/diagnostics/runtimeDiagnostics.ts`](../../src/shared/diagnostics/runtimeDiagnostics.ts)、
  [`src-tauri/src/logging.rs`](../../src-tauri/src/logging.rs)（`install_panic_hook`、`bind`）、
  [`src/shared/ui/ScrollEdgeButtons.tsx`](../../src/shared/ui/ScrollEdgeButtons.tsx) 与
  [`src/features/settings/TvQrSyncModal.tsx`](../../src/features/settings/TvQrSyncModal.tsx)。
- 标准版应用更新提醒、更新弹窗与关于页：[`src/shared/model/appUpdater.ts`](../../src/shared/model/appUpdater.ts)
  （`appUpdateKey`、`dismissAppUpdate`、`useAppUpdatePromptVisible`、`openAppUpdateDialog`、`closeAppUpdateDialog`、`useAppUpdateDialog`）、
  [`src/shared/ui/AppUpdateDot.tsx`](../../src/shared/ui/AppUpdateDot.tsx)、
  [`src/features/settings/AppUpdatePrompt.tsx`](../../src/features/settings/AppUpdatePrompt.tsx)、
  [`src/features/settings/UpdateDialog.tsx`](../../src/features/settings/UpdateDialog.tsx)（`UpdateDialog`、`UpdateDialogHost`）、
  [`src/features/settings/AppUpdateSettings.tsx`](../../src/features/settings/AppUpdateSettings.tsx) 与
  [`src/features/settings/AboutView.tsx`](../../src/features/settings/AboutView.tsx)。
- 跨平台官方语言包与方案 A 底部快捷切换：Rust 跨平台模块 [`src-tauri/src/i18n_packs/mod.rs`](../../src-tauri/src/i18n_packs/mod.rs)（无平台 `cfg` 割裂，统一覆盖 Windows、macOS、Linux、Android、iOS 与 HarmonyOS `target_env = "ohos"`）；前端方案 A 底部浮岛胶囊 [`src/shared/ui/QuickLanguageBar.tsx`](../../src/shared/ui/QuickLanguageBar.tsx) 与 [`src/styles/quick-language-bar.css`](../../src/styles/quick-language-bar.css)，挂载于全端使用协议页 [`src/shared/ui/UsageAgreement.tsx`](../../src/shared/ui/UsageAgreement.tsx) 与无源引导页 [`src/app/AcceptedApp.tsx`](../../src/app/AcceptedApp.tsx)、桌面端主壳 [`src/app/App.tsx`](../../src/app/App.tsx) 以及 Android TV 版 [`src/tv/TvApp.tsx`](../../src/tv/TvApp.tsx)（移动端进入主壳后不叠加该浮岛，由「设置 → 语言」完成切换；遥控器作用域与模态隔离见 [`src/tv/remote.ts`](../../src/tv/remote.ts)）。

## 主运行时路径

### iOS

1. `on_page_load(Finished)` 调 `ios_layout::apply()`：关闭 `UIScrollView` 的自动安全区
   inset，清零 content inset/offset，并在 80ms、350ms 再应用一次，避免首帧
   `viewport-fit=cover` 提交前的 47+34pt 空白带；运行期窗口尺寸或朝向变化（`nudge_frame = false`
   且 `frame != target_frame`）时单次直设 `view.setFrame(target_frame)`，不再执行 `-1pt` 缩高再恢复的二次布局，防止旋转或折叠切换瞬时撕裂；仅当安全区、滚动偏移或容器/视口几何实际发生变化时才执行 `adjustedContentInsetDidChange()`/`setNeedsLayout()`/`layoutIfNeeded()`，并对 `window.__HG_IOS_DUO__` 推送（非 `nudge_frame` 场景）与 `debug.log` 布局快照按几何摘要去重，避免键盘弹收或无变化重同步反复触发强制布局与写盘；同时把窗口尺寸、非对称 `safeAreaInsets` 与（iOS 27+
   经 `respondsToSelector:` 探测的）`verticalBarEdge` 同步给 `window.__HG_IOS_DUO__`（窗口原点经 `convertRect:toCoordinateSpace:` 换算到 `screen.coordinateSpace()`，确保 Split View 右半屏获得真实屏幕横坐标），`request_orientation` 横屏请求掩码为 `UIInterfaceOrientationMaskLandscape`（`24`）。[`viewportLayout.ts`](../../src/shared/lib/viewportLayout.ts)（经 [`iosDuo.ts`](../../src/shared/lib/iosDuo.ts) 兼容导出）将全移动端共享的展开/半折分栏（`side-third`、`side-half`、`seated` 与 `inner-port`，覆盖 iOS、Android、HarmonyOS 与 iPad）同 iOS 27 专属悬浮竖栏（`allowIosSideBar` 先排除含桌面网站标识在内的 iPad 及 Android/HarmonyOS，再按原生窗口中心点、`0.85` 分屏宽度阈值、非对称安全区与 Duo 比例判定 `data-ios-duo-bar-edge="left"|"right"`）严格解耦，避免 iPad 窄分屏或阔折叠误启用侧边竖栏（见 [viewport-layout.md](viewport-layout.md)）。
   前端在尺寸变化时防抖调 `sync_ios_layout` 重同步边界；`useViewportLayout`/`useIosDuoLayout` 在订阅与事件阶段同步双快照而不于渲染期改写单例状态，启动期 `installViewportLayoutRootSync()` 与主壳 `useViewportRootSync`/`useIosDuoRootSync` 仅跟踪并清理 Duo 自写 `--native-sa*`，避免在非 Duo 或未激活态误删 Android 注入的系统安全区变量。Duo 外屏竖屏/横屏、内屏展开与分屏时，悬浮玻璃导航居中嵌入对应侧边安全带（纯图标竖胶囊＋独立搜索圆钮，满屏铺底且不与 `--sar` 二次缩进；浅色模式选中胶囊样式仅限左右竖栏 `data-ios-duo-bar-edge="right"|"left"`，不泄漏至常规底栏；选中「搜索」时竖栏保持首页图标空心；粗指针外屏横屏与竖栏按钮以高优先级逻辑尺寸规则锁定 `36px`/`40px`/`42px`），播放页点赞/收藏/评论/更多列同步嵌入该侧边安全带并置于竖向胶囊上方（内屏横屏同样保留数值计数与透明风格，外屏横屏维持 36px 紧凑图标）、锁屏/解锁按钮互换至原视频画布内侧锚点，停靠右侧面板时 `.feed-mobile-top-tools` 保留在 `inert={controlsLocked}` 之外并按 `--duo-panel-w + --duo-hinge-gap` 对齐左侧舞台右上角（右侧悬浮竖栏 68px 避让仅作用于非全屏态 `:not(.fs-immersive):not(.fs-landscape)`，全屏态底栏已卸载，顶栏工具按舞台自身安全区对齐并与 `.mobile-fs-header` 无重叠），同时左侧舞台 `.feed-left-stage` 置 `--feed-sar: 0px` 消除重复安全区扣除（不影响 `.duo-dock-inner`）；坐姿半折（`inner-seated` / `splitMode === "seated"`）在 [`App.tsx`](../../src/app/App.tsx) 仅当首页 [`DuoSeatedDeck`](../../src/features/feed/DuoSeatedDeck.tsx) 实际挂载时隐藏底栏与归零 `bottomInset`（`DuoSeatedDeck` 无论视频或无视频图文帖均提供「更多」快捷控制中心入口），首页加载/空态/报错/被屏蔽期间保持底栏可切换；内屏竖屏无侧边状态栏时回归底部横栏；Android `MainActivity` 通过 `__HG_ANDROID__.setOrientation` / `setImmersive` 与 `onConfigurationChanged` 同步系统方向、沉浸栏与安全区。
   iOS 27.1 起，[`ios_duo_fold.m`](../../src-tauri/src/ios_duo_fold.m) 用贴合 WKWebView 的透明观察视图在 `publishFold:` 中于空边界/空窗口检查之前无条件读取 `reservedRegionsOfKind:UIViewReservedRegionKind.divisionRegionKind` 注册 UIKit 约束失效观察，再读取并发布横贯当前视口的折痕与两侧边界。
   窗口尺寸不变也能更新。完全展开时清空原生折痕；无原生支持时沿用 WebKit 的视口分段与原有尺寸判断。
2. 默认关闭 WKWebView 的文本交互和链接预览，消除长按快进时的系统放大镜/预览；输入框聚焦时
   前端调 `set_text_interaction(true)`，失焦再关闭。这个开关是 UIKit 级别的，不能用 CSS 替代。
3. 全屏播放进入与退出时，前端通过 `setMobileImmersive(enabled)` 调用 Tauri 命令 `set_immersive`，由
   `ios_layout::set_immersive_on_webview()` 在主线程读取 `UIWindow.rootViewController`（`TaoUIViewController`），
   对每个 selector 均经 `respondsToSelector:` 守卫后设置 `setPrefersStatusBarHidden:`、
   `setPrefersHomeIndicatorAutoHidden:` 与 `setPreferredScreenEdgesDeferringSystemGestures:`（全屏开启时为
   `UIRectEdgeBottom` = `4`，退出恢复 `0`）；无需 method swizzling，也不新增 Cargo 依赖。
4. `VideoSurface` 在 iOS 上不使用 `hg://`，而是先调 `media_http_origin()`，并在 `connectNativeMedia` 赋值 `video.src` 前设置 `crossOrigin="anonymous"`（与 `ios_media_http` 的 CORS 校验/响应头配合支持「微光效果」等画布采样）。后端在第一次请求时
   绑定 `127.0.0.1:0`，生成 32 字节随机 capability，返回
   `http://127.0.0.1:<port>/<capability>`；URL 必须带这个前缀，Host 必须精确等于该端口，
   只接受 `GET/HEAD`、`/hls`、`/seg`。最多 24 个连接、16 KiB 头和 64 个 header，读头 5 秒、
   整个请求 90 秒。
5. `app_origin()` 只允许 Tauri 自身 origin，或 debug 下显式 `TAURI_DEV_HOST` 的 1420 端口；
   缺失 `Origin` 仍受 capability + Host 约束，放宽网络策略也不会放宽这个 loopback 边界。
6. 原生触觉反馈：[`src/shared/lib/haptics.ts`](../../src/shared/lib/haptics.ts) 在无 Android `__HG_HAPTIC__` 桥接且运行于 iOS 时调用宿主命令 `trigger_haptic`（不再落入无反应的 `navigator.vibrate`），[`src-tauri/src/ios_layout.rs`](../../src-tauri/src/ios_layout.rs) 的 `trigger_haptic()` 在主线程将 `(kind, level)` 映射到 `UISelectionFeedbackGenerator`/`UIImpactFeedbackGenerator`（iOS 17.5+ 使用 `feedbackGeneratorForView:`/`feedbackGeneratorWithStyle:forView:` 并按当前 `WKWebView` 弱引用复用，避免每次点击重复追加 `UIInteraction`；旧版 iOS 回退 `alloc`/`init` 临时实例），无主窗口或未挂窗时静默跳过。
7. iOS 外部 `.json`/`.hgsrc` 文件打开：[`Info.ios.plist`](../../src-tauri/Info.ios.plist) 声明 `LSSupportsOpeningDocumentsInPlace = false`、`CFBundleDocumentTypes`（`public.json` 设 `LSHandlerRank = Alternate`，自定义 `com.hghubx.source` 设 `Owner`）与 `UTExportedTypeDeclarations`（扩展名 `hgsrc`）。热启动经 `RunEvent::Opened` 入队；因 `tao 0.37` 的 `TaoSceneDelegate` 在首次 `scene:willConnectToSession:options:` 中忽略 `options.URLContexts`，[`ios_file_open.m`](../../src-tauri/src/ios_file_open.m) 在 `Builder::build` 注册类后、`UIApplicationMain` 启动前挂钩该 selector 缓存冷启动文件 URL，由 `setup` 经 `ios_layout::bind_file_open_app()` 排空入队，后台读取通过 `with_security_scoped_file()` 包裹 `NSURL` 安全作用域访问。
8. iOS 局域网互联权限与 TN3179 发现回退：[`Info.ios.plist`](../../src-tauri/Info.ios.plist) 的 `NSLocalNetworkUsageDescription` 已泛化为跨设备局域网互联说明；因 iOS 14+（TN3179）未申请 `com.apple.developer.networking.multicast` entitlement 时可能限制 UDP 广播，[`src-tauri/src/source/lan/discovery.rs`](../../src-tauri/src/source/lan/discovery.rs) 在探测本机私网接口后额外支持面向 `/24` 网段的限速 UDP 单播探测及已配对设备直连探测，并在系统拒绝本地网络权限时将 `localNetworkError` 回传前端提示前往系统设置授权。
9. **画面增强禁用（不变量 14 底层限制说明）**：因 iOS/iPadOS WKWebView 硬件解码 `<video>` 表面向 WebGL 纹理采样与帧同步存在底层限制，`isPictureEnhanceSupported()` 在 `isIos` 上返回 `false`，跳过画布渲染并隐藏设置页开关与搜索项（保留已保存本地偏好不删除）；`<video>` 仍保留 `crossOrigin="anonymous"` 以支持「微光效果」画布采样与原生媒体测试。
10. **WKWebView 稳定性守卫（不变量 14 底层限制说明）**：① [`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 中 `hg://` 异步协议处理器在 `ios`/`macos` 通过 `app.run_on_main_thread(...)` 把 `responder.respond(resp)` 派发回 Apple 主线程，确保 `WKURLSchemeTask` 回调与 `webView:stopURLSchemeTask:` 串行，消除跨线程竞态导致的 WebKit 僵死风险；② [`src/styles/ios.css`](../../src/styles/ios.css) 在 `.plat-ios` 下对 `.ios-media-grid > :nth-child(n+7)`、`.ios-rank-grid > :nth-child(n+11)` 与 `.grid > .ios-topic-card:nth-child(n+9)` 显式覆写 `content-visibility: visible; contain-intrinsic-size: auto`，规避 iOS WebKit 长列表 `content-visibility: auto` 的滚动/排版卡顿风险（不影响任何用户可见功能）。
11. **原生 `AVAudioSession`、后台音频与系统播控对齐（及自动画中画底层限制说明）**：[`Info.ios.plist`](../../src-tauri/Info.ios.plist) 声明 `UIBackgroundModes` 为 `audio`，[`src-tauri/tauri.conf.json`](../../src-tauri/tauri.conf.json) 在 `bundle.iOS.frameworks` 声明 `AVFoundation` 与 `AVFAudio`（由 `tauri ios init` 写入 XcodeGen `project.yml` 的 SDK 依赖，确保 Xcode 最终链接 `libapp.a` 时传入 `-framework AVFoundation -framework AVFAudio`），[`src-tauri/build.rs`](../../src-tauri/build.rs) 在 `CARGO_CFG_TARGET_OS == "ios"` 下以 `-fobjc-arc` 编译 [`src-tauri/src/ios_media_session.m`](../../src-tauri/src/ios_media_session.m) 并声明框架链接，由 [`src-tauri/src/ios_media_session.rs`](../../src-tauri/src/ios_media_session.rs) 挂接 [`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 的跨平台共享命令 `sync_native_media_session`、`clear_native_media_session` 与 `hg:media-action` 事件。前端 [`mediaSession.ts`](../../src/features/playback/mediaSession.ts) 通过标准 Web `navigator.mediaSession` 向控制中心、锁屏与灵动岛提供元数据、紧凑本地采样封面（iOS 限制最长边 `<= 192px`、`<= 48 KB` base64 以规避 SpringBoard 解码落灰；视频帧回退采样按 `mediaKey` 设失败上限与退避，跨域污染立即终止，避免持续离屏画布回读）、按推算漂移去重后的进度（切集/加载过渡归零清理旧进度条，`volumechange` 按静音阈值过滤抖动与去抖）与播控回调，并仅在 `(playing, backgroundPlay, muted)` 变化时同步原生 `AVAudioSession`（不随 1.5 秒进度节流心跳重复发 IPC，也不经 IPC 传输封面 base64、上游 URL 或凭据）。启动初始化、静音播放与会话释放后均仅停用宿主音频会话并被动将音频类别停靠在 `AVAudioSessionCategoryAmbient`（绝不对 `Ambient` 调用 `setActive:YES`，避免宿主进程与 `WKWebView` `GPUProcess` 形成活跃双会话冲突；前端同步在支持 `navigator.audioSession` 的 iOS 16.4+ 切至 `ambient` 且 Web `playbackState` 保持 `none`），既不打断其他音乐/播客也不抢占灵动岛，亦不在静音切后台时维持无声保活；有声播放激活时通过 `spawn_blocking` 串行配置独占 `AVAudioSessionCategoryPlayback` + `AVAudioSessionModeDefault`（不设 `MixWithOthers` 也不反复在 `Default`/`MoviePlayback` 间重建音频图，仅在模式变化或恢复事件时重申），前端 [`VideoSurface.tsx`](../../src/features/playback/VideoSurface.tsx) 在活跃播放态取消静音时先经 [`mediaSession.ts`](../../src/features/playback/mediaSession.ts) 的 `prepareIosUnmute` 完成宿主 `Playback` 会话切换与 `navigator.audioSession.type = "playback"` 再清除 `video.muted`，并在 650ms 静音切换窗口内对非显式暂停的 WebKit 被动暂停执行有界续播兜底（绝不覆盖显式暂停）；有声视频暂停时，原生侧经单调令牌延迟释放（前台 1.5 秒、后台保活 4 秒，避开 600ms 静音→有声过渡窗与短时缓冲切集），若仍处于暂停且未被外部中断则调用 `setActive:NO`（携带 `AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation`）并被动停靠 `Ambient`，后台显式暂停同步经前端释放会话，防止 CoreAudio/`mediaserverd` 常活；原生侧在 600ms 前台静音→有声切换窗内忽略 `GPUProcess` 引发的自中断，其余场景正常监听 `AVAudioSessionInterruptionNotification`（非自中断的 `InterruptionTypeBegan` 立即按单调代次复位 `gDesiredAudioMode`/`gAppliedAudioMode` 并置重申标记、绝不在中断期间误发 `setActive:NO`，保证 `Ended` 未带 `ShouldResume` 或用户手动续播时重新执行 `[session setActive:YES]` 且不向 `Ambient` 调用 `setActive:YES`；仅非静音播放期中断发送 `pause`，中断结束携带 `AVAudioSessionInterruptionOptionShouldResume` 时先重激活独占会话再发送 `play`）、`AVAudioSessionRouteChangeNotification`（仅非静音播放期耳机/蓝牙断开 `OldDeviceUnavailable` 立即发送 `pause` 防止外放）与 `AVAudioSessionMediaServicesWereResetNotification`（仅在 `gPlaying` 且非静音时重激活）。仅在开启「后台播放」且处于非静音活跃播放态时，`UIApplicationDidEnterBackgroundNotification` 同步重申独占音频会话并借短时 `UIBackgroundTask` 派发单次受守卫的 `bg_resume` 抵消 WKWebView 切后台对 `<video>` 的默认暂停；未满足后台播放条件（含关闭「后台播放」、已暂停或静音）切入后台时同步停用已激活的 `AVAudioSession` 并结束后台任务，前端经 [`usePlaybackActivity.ts`](../../src/features/playback/usePlaybackActivity.ts) 的 `registerVideoPlayWanted` 复核播放意图，绝不覆盖用户显式暂停。依不变量 14 注明：iOS/iPadOS `WKWebView` 内嵌 `<video>` 不提供原生 `AVPlayerViewController` 退后台自动进入画中画的公开宿主接口，因此 iOS 退后台聚焦于受控「后台播放」音频与系统播控卡片。

12. **零权限独立源站浏览窗（iOS / 桌面 / Android / HarmonyOS 对等，TV 底层排除）**：iOS 经 [`src-tauri/src/ios_source_browser.rs`](../../src-tauri/src/ios_source_browser.rs) 与 [`src-tauri/src/ios_source_browser.m`](../../src-tauri/src/ios_source_browser.m)（链接系统 `WebKit` 框架）在根控制器上弹出全屏模态 `WKWebView`，固定使用 `WKWebsiteDataStore.nonPersistentDataStore`、不透明深底 `wv.opaque = YES`（消除冗余透明合成）、零 `WKScriptMessageHandler`、`WKNavigationDelegate` 源白名单锁域与 `WKUIDelegate` 弹窗拦截；[`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 中 `on_page_load` 仅对 `"main"` 窗口执行 `ios_layout` 调整，避免干扰独立浏览窗。桌面三端（Windows/macOS/Linux）经 [`src-tauri/src/source/browser.rs`](../../src-tauri/src/source/browser.rs) 创建无 Tauri IPC 能力的 `source-browser-<seq>` 无痕窗口（Linux `linux_webview::configure` 的 `NoProxy` 仅作用于 `"main"`，保持浏览窗走系统/VPN 代理）。Android 标准版经 [`src-tauri/android/SourceBrowserActivity.kt`](../../src-tauri/android/SourceBrowserActivity.kt)（`:source_browser` 独立进程 + API 28+ `setDataDirectorySuffix("source_browser")`）呈现零 `@JavascriptInterface` 浏览页，并在 `onPause()`/`onResume()` 同步转发 `webView.onPause()`/`pauseTimers()` 与 `resumeTimers()`/`onResume()`（切后台立即休眠独立进程网页媒体与脚本），关闭时清理独立存储；HarmonyOS 经 [`src-tauri/src/ohos_window.rs`](../../src-tauri/src/ohos_window.rs) 与 [`scripts/patch-ohos-project.mjs`](../../scripts/patch-ohos-project.mjs) 注入的 `SourceBrowserSheet.ets` 打开 `incognitoMode: true` 的全屏 ArkWeb 弹窗。依不变量 14，Android TV 因遥控器方向键无法可靠操控任意网页与验证组件，按硬件底层限制不暴露该入口。
13. **插件浏览器模式取页面薄驱动（桌面三端 / iOS / Android / HarmonyOS 对等，TV 静默支持且交互验证排除）**：统一状态机、挑战检测、同源 `window.fetch()` 并发快路径与安全边界全部收口在 [`src-tauri/src/source/browser_fetch.rs`](../../src-tauri/src/source/browser_fetch.rs)，各平台只实现 `navigate` / `eval_js` / `set_visible` / `get_cookies` / `clear` 五个薄原语并回传权威原生 `native_url`、`load_seq` 与 `user_cancelled`。桌面三端经 [`src-tauri/src/source/browser_fetch_desktop.rs`](../../src-tauri/src/source/browser_fetch_desktop.rs) 按源维护零 IPC 隐藏无痕 `source-bfetch-<seq>` `WebviewWindow`（关闭聚焦/任务栏/拖放/下载与弹窗；Windows 额外绑定按源独立 `app_cache_dir/browser-fetch/` 数据目录并在清理时尽力删除；Linux 经 `webkit2gtk` `evaluate_javascript`、Windows 经 `webview2-com` `ExecuteScript`、macOS 经 [`src-tauri/src/macos_browser_fetch.m`](../../src-tauri/src/macos_browser_fetch.m) `WKWebView` 求值并通过 `win.cookies()` 按 RFC 6265 过滤父域/路径/过期/安全 Cookie）；iOS 经 [`src-tauri/src/ios_browser_fetch.rs`](../../src-tauri/src/ios_browser_fetch.rs) 与 [`src-tauri/src/ios_browser_fetch.m`](../../src-tauri/src/ios_browser_fetch.m) 维护按源隔离的 `WKWebsiteDataStore.nonPersistentDataStore`（RFC 6265 Cookie 过滤与单模态防嵌套关闭）；Android 经 [`src-tauri/android/SourceBrowserFetchBridge.kt`](../../src-tauri/android/SourceBrowserFetchBridge.kt) 在独立 `:source_browser_fetch` 进程运行按源隔离的零 `@JavascriptInterface` `WebView` 池（`bindService` + `Messenger` + 超 64 KiB `ParcelFileDescriptor` 规避 Binder 上限、API 24–27 保护主壳存储不调 `WebStorage.deleteAllData()`、交互页由前台 `MainActivity` 启动复用同一活 `WebView` 规避后台启动拦截），并经 [`src/shared/lib/sourceBrowserFetch.ts`](../../src/shared/lib/sourceBrowserFetch.ts) 的 `__ready__` 握手与一次性 128-bit 令牌 `source_browser_fetch_complete` 回传；HarmonyOS 经 [`src-tauri/src/ohos_window.rs`](../../src-tauri/src/ohos_window.rs) 与 `BrowserFetchSheet.ets` 驱动 `incognitoMode: true` ArkWeb。切源、移除源、登出、清缓存与主窗口关闭/销毁统一销毁并清空隔离会话。依不变量 14，Android TV 端接入同一 `:source_browser_fetch` 静默取页服务支持后台加载与同源 `window.fetch()` 快路径，仅因遥控器方向键无法可靠操作网页人机验证，按硬件底层限制排除交互弹窗并返回 `error.sourceBrowserFetchInteractiveUnsupportedTv`。

### macOS

1. `tauri.macos.conf.json` 把主窗口设为 `create:false`、`decorations:true`、
   `titleBarStyle:"Overlay"`、`hiddenTitle:true`。`setup` 调 `macos_titlebar::create_main_window()`
   自己创建窗口。
2. `measure_buttons()` 创建一个不显示的探测窗口，读取系统红绿灯的 `height/bottom`；
   `centered_y()` 解出按钮中心与 44pt 标题栏中心对齐的 `trafficLightPosition.y`，测量失败时
   回退配置里的 24。`TITLEBAR_HEIGHT` 必须与 `src/index.css` 的 `.win-titlebar` 高度一致。
3. 系统代理匹配使用 `hyper_util` 的 `Matcher::from_system()`，`apple_proxy::routes_target()`
   保留 macOS 的 per-scheme、`NO_PROXY` 和 SOCKS 规则；iOS 没有系统代理读取，只匹配进程代理
   环境变量，VPN/TUN 由系统接管。
4. macOS 外部 `.json`/`.hgsrc` 文件打开与本地网络权限：[`tauri.macos.conf.json`](../../src-tauri/tauri.macos.conf.json) 为 `.json` 声明 `public.json` + `role: Viewer` + `rank: Alternate`（不抢占默认 JSON 编辑器），为 `.hgsrc` 声明 `com.hghubx.source`（`rank: Owner`），并通过 `bundle.macOS.infoPlist` 挂载 [`Info.macos.plist`](../../src-tauri/Info.macos.plist) 声明 `NSLocalNetworkUsageDescription`（满足 macOS Sequoia+ 本地网络权限提示要求）。冷启动检查 `std::env::args_os()` 与 `app.deep_link().get_current()` 中的 `file://` URL，运行期经 `RunEvent::Opened`（聚焦主窗口）及 `single_instance` 回调入队到 [`file_import.rs`](../../src-tauri/src/source/file_import.rs)。
5. **画面增强禁用（不变量 14 底层限制说明）**：因 macOS WKWebView 硬件解码 `<video>` 表面向 WebGL 纹理采样与帧同步存在底层限制，`isPictureEnhanceSupported()` 在 `isMacosWebKit`（`isMacos && !/Chrome|Chromium|Edg\//i.test(ua)`，与 macOS 下的 Chromium 自动化测试环境区分）上返回 `false`，跳过画布渲染并隐藏设置页开关与搜索项（保留已保存本地偏好不删除）；`<video>` 仍保留 `crossOrigin="anonymous"` 以支持「微光效果」与「平衡音量」。

### Linux

1. WebKitGTK 4.1 默认没有 MediaSource，hls.js 用不上；`<video>` 交给 GStreamer，而 GStreamer
   不认 `hg://`。`setup` 调 `linux_http::start()`，在 `127.0.0.1:17650` 起一个只服务
   `/img`、`/hls`、`/seg` 的 HTTP 代理。
2. `linux_http::serve()` 只接受 `GET/HEAD` 且要求唯一合法 `Host` 与至多一个合法 `Origin`，
   单线程处理每个连接，读/写超时 30 秒；只处理单个、无 `If-Range` 的 `Range`，
   HEAD（含错误响应）保留表示长度但不发 body。响应头只保留一份
   `Content-Length`/CORS，并强制 `Connection: close`。
3. `linux_webview::configure()` 在 WebKit 的 `WebsiteDataManager` 上设置 `NoProxy`（API/CDN
   仍由 Rust 按用户代理访问，只防止 127.0.0.1 媒体请求被 GNOME 代理二次转发），并把 WebKitGTK
   的 `enter-fullscreen`/`leave-fullscreen` 信号桥接到 `tauri::Window::set_fullscreen`（对齐
   Windows `ContainsFullScreenElementChanged` 行为）。`media::LOCAL_ORIGIN` 在这里等于
   `http://127.0.0.1:17650`，与前端 `LOCAL` 必须同步修改。
4. Linux bundling 发布 deb 与 rpm：`.deb` 强依赖 GStreamer `base`/`good`/`bad`/`ugly`/`libav`（现代零拷贝 `libgstva.so` 已内置于 `gstreamer1.0-plugins-bad`，移除已弃用的 `gstreamer1.0-vaapi`）并通过 `recommends` 推荐 `mesa-va-drivers` 与 `intel-media-va-driver | intel-media-va-driver-non-free`（覆盖 AMD Radeon 与 Intel 核显且不与 `-non-free` 冲突）；`.rpm` 强依赖 `gstreamer1-plugins-bad-free` 并通过 `recommends` 推荐 `gstreamer1-plugins-ugly-free`、`gstreamer1-libav`、`mesa-va-drivers` 与 `intel-media-driver`（移除过时的 `gstreamer1-vaapi`）；[`tauri.linux.conf.json`](../../src-tauri/tauri.linux.conf.json) 声明 `.json`/`.hgsrc` 的 `application/json` 关联（仅在桌面「打开方式」中注册，不覆盖用户默认编辑器），冷启动扫描 `args_os`，热启动由 `single_instance` 结合 `cwd` 解析相对路径并入队。因 Linux WebKitGTK 存在 GStreamer/DMABUF 硬件解码 `<video>` 表面向 WebGL / 2D 画布采样与帧同步限制，`isPictureEnhanceSupported()` 与 `isAmbientGlowSupported()` 在 `isLinuxWebKit` 上均返回 `false`，设置页隐藏对应开关与搜索项且 `<video>` 不加 `crossOrigin`（保留已保存偏好不删除）。
5. **合成器 `backdrop-filter` 材质降级（不变量 14 底层限制说明）**：Linux WebKitGTK（Cairo/GL 合成路径）与 Android/HarmonyOS WebView（Skia/ArkWeb 帧缓冲回读）对半透明 `backdrop-filter: blur(...)` 存在显著回读与掉帧开销，因此仅在材质层将其退回实体 `--ios-glass-solid`（对齐 `var(--p-bg)`，使弹层内 `--p-s1` 磁贴与设置卡片在无模糊态及 `theme-transitioning`/`prefers-reduced-transparency` 下保持一级浮起层级；未分层业务样式严禁单独覆写 `.ios-dialog` 的 `background` 以免越过 `@layer components` 暴露底层视频黑边切缝，且不删减任何控件或交互功能）：`.win-search-launch` 位于不透明 `.win-sidebar` 之上，全桌面端统一移除冗余 `backdrop-filter`；`.ios-dialog`、`.duo-dock-panel`、`.ios-filter-menu`、`.ios-sort-menu`、`.qlb-pill-group`/`.qlb-popover`、`.scroll-edge-btn` 与 `.ios-toast-host` 在 `.plat-android`/`.plat-harmony`/`.plat-linux` 上停用模糊回读，`.plat-linux` 另对播放器浮层控件（`.desktop-context-header > button`、`.player-speed-menu`、`.desktop-seek-preview`、`.post-player-seek-pill`）、`.desktop-dock` 与 `.ios-shelf-arrow` 关闭 `backdrop-filter`。同时 [`runtimeDiagnostics.ts`](../../src/shared/diagnostics/runtimeDiagnostics.ts) 在标准版首屏前调用 `installViewportLayoutRootSync()`，将 [`src/styles/ios-duo.css`](../../src/styles/ios-duo.css) 按需加载扩展至标准版全体移动端（`isMobile && !isTv`，桌面与 TV 保持零字节开销），而 [`src/shared/diagnostics/layoutDiagnostics.ts`](../../src/shared/diagnostics/layoutDiagnostics.ts) 仍仅在 `platform === "ios"` 时按需加载，延后至 `LaunchAnimation` 释放 `data-hg-launching` 后空闲采样并以单次三探针批量读取消除交错回流。

### Windows

1. `tauri.conf.json` 的窗口 `decorations:false`，前端 `DesktopChrome` 用
   `data-tauri-drag-region` 提供标题栏（非 macOS 窗口控制键贴齐右上边缘 `46×44px`）；无状态 `DesktopWindowBar` 与 [`ResizeHandles.tsx`](../../src/app/shell/ResizeHandles.tsx) 除主壳 `App.tsx` 外，也挂载在桌面端协议页（[`UsageAgreement.tsx`](../../src/shared/ui/UsageAgreement.tsx)）与无源引导页（[`AcceptedApp.tsx`](../../src/app/AcceptedApp.tsx)），保证 Windows/Linux 无边框窗口在首启与导入源阶段始终可拖拽、缩放及最小化/最大化/关闭。
2. 媒体 `LOCAL_ORIGIN` 是 `http://hg.localhost`（Tauri 自定义协议在 Windows WebView2 上的
   形态）。导航守卫仅将精确匹配的 `tauri.localhost`、`hg.localhost`、`ipc.localhost`（`network_policy::is_internal_webview_host`）当作进程内地址（不放行泛 `*.localhost`），后端仍按严格模式做 SSRF 校验。
3. 系统代理判断读 `HKCU\...\Internet Settings` 的 `ProxyEnable`/`ProxyServer`；真正的代理
   读取交给 reqwest 的 `system-proxy`。`system_proxy_fingerprint()` 把注册表值纳入媒体配置代次，
   代理软件开关后不会复用旧客户端。PAC 不支持。
4. 桌面端（Windows / macOS / Linux）通过 `tauri.conf.json` 的 `plugins.deep-link.desktop.schemes`
   声明 `hghubx` 协议，并在 [`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 仅对桌面目标接入
   `tauri-plugin-single-instance`（`features = ["deep-link"]`）与 `tauri-plugin-deep-link`：
   Windows 与 Linux 启动时调用 `register_all()` 自动注册协议（兼容便携包与解压版），已运行实例
   收到二次启动或 macOS `OpenURL` 时聚焦主窗口并经 `hg:deep-link` / `source_take_deep_link` 弹出导入确认框。
5. Windows 外部 `.json`/`.hgsrc` 文件打开：严禁把 `fileAssociations` 写入共享 `tauri.conf.json`（会向 Android 与 Android TV 自动注入冲突的 `AndroidManifest.xml` intent-filter）。因 Tauri NSIS 的 `APP_ASSOCIATE` 宏会覆写扩展名默认 ProgID，[`tauri.windows.conf.json`](../../src-tauri/tauri.windows.conf.json) 仅关联自有扩展名 `.hgsrc`（ProgID `HGhubX.Source`），再由 [`src-tauri/nsis/updater-guard.nsh`](../../src-tauri/nsis/updater-guard.nsh) 的 `NSIS_HOOK_POSTINSTALL`/`NSIS_HOOK_POSTUNINSTALL` 仅向 `Software\Classes\.json\OpenWithProgids` 写入/清理 `HGhubX.Source`，在「打开方式」中暴露 HGhubX 而不劫持用户默认 `.json` 编辑器；冷启动与 `single_instance` 均将 `.json`/`.hgsrc` 路径交给 [`file_import.rs`](../../src-tauri/src/source/file_import.rs)。

### 桌面应用内更新

1. [`updater/desktop.rs`](../../src-tauri/src/updater/desktop.rs) 在新版含正式更新清单且本机安装形态
   可确认时启用「下载并安装」。原生更新入口只接受
   已展示的版本标签，不接收任意链接、路径或命令。更新源限本仓库正式发布，下载完成后使用编入
   客户端的公钥验签，并校验签名绑定的版本与所选版本一致。
2. Windows 仅给已安装的 NSIS 版启动已验签的安装程序，便携版仍打开发布页；macOS 已安装的应用使用
   匹配架构的签名应用归档。Linux 按当前安装格式使用 `.deb` 或 `.rpm`，需要提权时交给系统授权，
   应用不收集管理员密码。安装失败保留原下载入口，不改用其它平台或格式的包。
3. 更新由用户主动发起。原生端先登记本次下载，取消只影响这一笔任务；交给安装器之前可以取消，
   交接后由系统控制。应用内安装还会按实际安装版本防止降级：Windows 的更新模式在写入前复核版本，
   macOS 复核磁盘上的应用版本，DEB/RPM 不允许覆盖更高版本。普通手动安装保持原有策略。
   Windows 由安装器接管退出和重启；macOS 和 Linux 安装成功后提示用户重启。
   自动检查不会关闭窗口或打断播放。
4. GitHub API 限流回退：[`updater/fallback.rs`](../../src-tauri/src/updater/fallback.rs) 在标准版检查更新（[`updater.rs`](../../src-tauri/src/updater.rs)）、TV 检查更新（`check_tv`）、桌面应用内更新（[`updater/desktop.rs`](../../src-tauri/src/updater/desktop.rs)）及 Android 标准版应用内更新（[`updater/android.rs`](../../src-tauri/src/updater/android.rs)）访问 `api.github.com` 遇到 `403`/`429` 限流（常见于共享代理/VPN 出口 IP 耗尽 60 次/小时未认证配额）时，自动回退至官方 `https://github.com/zxsos/HGhubX/` 免限流静态链路：标准版通过 `releases/latest` 302 跳转定位最新 `v*` 标签并读取 `SHA256SUMS.txt`（检查更新时并行尽力拉取 `releases.atom` 获取发布时间与说明），TV 版通过 `releases.atom` 挑选最新正式 `tv-vX.Y.Z` 标签并读取其 `SHA256SUMS.txt`，仅对命中的目标产物发 `HEAD` 获取字节大小；全链路继续经由共享 DNS 固定客户端与逐跳重定向校验（仅放行 `release-assets.githubusercontent.com` / `objects.githubusercontent.com`），不削弱签名与 SHA-256 校验边界。

### 标准版应用更新提醒、更新弹窗与关于页

1. **浮窗更新提醒与红点同步**：[`AppUpdatePrompt`](../../src/features/settings/AppUpdatePrompt.tsx) 在 [`App.tsx`](../../src/app/App.tsx) 的 `DesktopShell`（右上角 `top: 56px; right: 24px` 浮卡，与桌面底部 `bottom: 24px` 的 `ToastHost` 分离不重叠）与 `MobileShell`（顶部安全区内避让 `--sat`/`--sal`/`--sar` 及 iPhone Duo 侧边竖栏）统一挂载，当全屏、清屏、锁屏、登录弹窗、视频源弹窗或栈顶为「设置」页时由 `suppressed` 抑制显示，且 `UpdateDialogHost` 打开期间自动隐藏。用户点击桌面「此版忽略」/`×` 或移动端「忽略」后，经 `dismissAppUpdate()` 将当前版本标识（`tag` 或 `latest`）写入 `hghubx_update_dismissed_v1` 并弹出 `toast` 提示「本版本不再显示更新提醒，可在设置中随时更新」；浮窗关闭后，桌面侧栏设置图标与移动端底栏 `TabBar`（及 iPhone Duo 竖栏）「我的」页签上的 [`AppUpdateDot`](../../src/shared/ui/AppUpdateDot.tsx) 仍保持显示直至更新或无新版本。
2. **全局更新弹窗与仪表盘进度面板**：[`UpdateDialogHost`](../../src/features/settings/UpdateDialog.tsx) 在 [`AcceptedApp.tsx`](../../src/app/AcceptedApp.tsx) 的 `SourceGate` 中单点挂载，供浮窗「立即查看」/「查看」、设置页高亮卡片「去更新」与关于页更新条经 `openAppUpdateDialog()` 统一打开；弹窗宽度 `520px` 并采用统一 `DialogHeader`（下载进行中禁用关闭键并展示可见锁止提示 `.hg-upd-lock-note`），下载/校验/安装期间以自定义 `role="progressbar"` 进度条（8px 轨道、确定态百分比与按 `asset.size` 估算的已下载/总字节读数、不定态扫光动画）配合三节点步骤轨（`1. 下载安装包 → 2. 校验完整性 → 3. 启动安装`）呈现全流程，不使用原生 `<progress>`，并分别提供完成卡片、失败恢复操作卡片及 iOS/HarmonyOS 自签提示。设置页 [`AppUpdateSettings`](../../src/features/settings/AppUpdateSettings.tsx) 在存在可用更新时切换为带发布日期/安装包体积与「去更新」按钮的高亮横幅卡片，无更新时保持常规「检查更新」行。
3. **品牌卡关于页（桌面弹窗 / 移动全屏子页）**：[`AboutView`](../../src/features/settings/AboutView.tsx) 在桌面端及宽屏以 `DialogHeader` + `Modal` 打开，在窄屏移动端（`isMobile && !wide`）以全屏 Portal 子页呈现（带 `.ios-subpage-header` 返回栏、`registerOverlayBack`、`useEdgeSwipeBack` 与 `useDialogFocusTrap`，硬件返回键、Escape 与左缘右滑先关闭关于页再回到设置页）。内容采用品牌头卡（Logo、点击复制 `HGhubX v{APP_VERSION} ({platform})` 的版本胶囊与内嵌更新状态/检查条）、双列「项目仓库」/「TG 反馈群」快捷瓷贴、≥44px 的桌面「快捷键」（派发 `hg:open-shortcuts`）/「问题反馈」/「开源许可」/「使用条款与免责声明」列表行与可折叠的「非商业使用与地区说明」，点击「使用条款与免责声明」可在其上叠层打开协议弹窗。

### Android

1. 自定义协议在 Android WebView 中表现为 `http://hg.localhost`，导航守卫仅显式放行
   `tauri.localhost`、`hg.localhost`、`ipc.localhost` 三个进程内主机名；这只是在拦截自定义协议时产生的进程内地址，不是外网导航。
2. 严格模式下，部分 Android WebView 对 `hg://` 拦截请求不给 `Origin`（或空串/`"null"`）。
   `lib.rs` 的 `origin_ok` 允许这三种情况进入 `media::handle`，但 handler 只接受
   `/img`、`/hls`、`/seg` 且后端仍做目标地址策略校验；缺 Origin 不等于开放代理。
3. 移动布局在 `App.tsx` 用 `plat-android`、安全区变量和 `MobileShell`；`ContentPreferences`、
   `ios/` 控件在 Android 复用触屏样式。Android 系统 Wi-Fi 代理不被 reqwest 采用，只有
   VPN/TUN 或显式 `HGHUBX_PROXY`。
4. `bundle.android.minSdkVersion=24`，`versionCode` 由 `scripts/set-version.mjs` 写入；签名只在
   release workflow 中用 secrets 完成。
5. 标准版每次创建 `MainActivity` 时注册系统返回回调，物理键和系统侧滑均将返回交给当前 WebView，
   不依赖旧 Activity 上的插件回调。回调发送可取消的 `hg:android-back`，与 Tauri `app|back-button`
   兼容路径互斥触发。输入法仍可见时只收键盘；没有前端监听时，仍在前台的 Activity 才退至后台。
   `App.tsx` 与启动动画（`LaunchAnimation`）可同时监听返回。
   已同意协议的老用户在动画期间就挂载 App（冷启动优化），此时返回只归动画（跳过动画）：
   `StartupGate` 在覆盖层分支持有 `holdBackForStartup()`，`runBack()` 见门直接消费不导航，
   覆盖层卸载时释放（引用计数 + 幂等释放，StrictMode 安全）。动画结束后只剩 App 监听，
   顺序恢复为 面板/弹层 → 全屏 → 登录框 → 页面栈 → 回首页 → 退至后台。未同意首启不持门。
   TV 版走 `registerBack`（remote.ts 的 scope 分发），不经 `runBack()`，门对 TV 无影响。
   Android 端的根页返回、协议页退出及 TV 端 PIN/首页退出统一经
   [`src/shared/lib/appLifecycle.ts`](../../src/shared/lib/appLifecycle.ts) 的 `exitApp()` 调用原生
   WebView 桥接 `window.__HG_ANDROID__.moveToBackground()`（标准版由
   [`scripts/patch-android-splash.mjs`](../../scripts/patch-android-splash.mjs) 写入 `AppBridge`，
   TV 版由 [`src-tauri/tv/android/MainActivity.kt`](../../src-tauri/tv/android/MainActivity.kt) 提供
   `TvAppBridge`，在 UI 线程执行 `moveTaskToBack(true)`），仅在非 Android 或无桥接时回退
   `plugin:app|exit`；由此避免 Tauri `AppPlugin.exit` 调 `activity.finishAffinity()` 后，旧
   `MainActivity` 延迟 `onDestroy()` 结束 `tao` 事件循环并触发 `std::process::exit(0)`，把用户紧接着
   重新点开的新前台 `MainActivity` 一并杀掉。标准版 `AppBridge.setOrientation(false)` 在切回竖屏时通过 `OrientationEventListener` 等待满 `450ms` 且物理朝向回到竖直竖屏（`orientation <= 35 || orientation >= 325`）或平放/未知朝向（`ORIENTATION_UNKNOWN`）后恢复 `SCREEN_ORIENTATION_UNSPECIFIED`（无法探测传感器时退回 450ms 延时，并设 8 秒上限自动停用 `OrientationEventListener` 防止倾斜持机常驻采样加速度计；旧 token 计时器与监听不干扰新会话，并于 `setOrientation(true)`、待竖屏态 `onStop()` 及 `onDestroy()` 清理监听并避免离场锁死方向）；`pushInsets()` 复用缓存 WebView 并按最终样式脚本去重（避免输入法可见期间每次布局重跑 `evaluateJavascript`），`deliverDeepLink()` 投递到已挂接 WebView 后立即清空 `pendingDeepLink` 并在前端确认处理后跳过剩余重试；[`scripts/patch-android-splash.mjs`](../../scripts/patch-android-splash.mjs) 的 `previousPatchedHashes` 同步保留既有版本的真实求值模板摘要以便无损升级。
6. 老 WebView（标准版 Chromium 66/旧 iOS WKWebView，TV 版下探至 Tauri 2 IPC 协议下限 Chromium 60）启动支持分三层：
   `index.html` 内嵌 ES5 启动看门狗（模块图之外的 error/unhandledrejection 监听 +
   15s 超时，失败渲染可复制诊断的 `#hg-startup-error` 面板）；`src/legacyRuntime.ts`
   补 `globalThis`/`Object.fromEntries`/`Promise.prototype.finally`/`Promise.allSettled`/`flat(Map)`/`String.prototype.trimStart`/`trimEnd`/`matchAll`/`AbortController`/`AbortSignal`/`queueMicrotask`/
   `matchMedia.addEventListener`/`ResizeObserver` 等运行时 API，并探测 flex-gap 写
   `data-legacy-flex-gap`；构建层 `vite.config.ts` 对标准版保持 `chrome66/safari14.1` 语法目标与 ESM 懒加载分包，对 TV 版单独切为 `chrome60` 语法目标、`format: "iife"` + `inlineDynamicImports: true` 单包经典 `<script defer>`，
   `scripts/legacy-css.ts`（与 `vite.config.ts` 的按需独立样式资产共用 `legacyValueFallbacks`）在 CSS 汇总后按目标版本（标准版 `Chrome >= 66 / Safari >= 13`，TV 版 `Chrome >= 60`，保留 `rgba()` 与 `grid-gap` 回退）执行 `dvh`/`dvw` 克隆与按双色权重的 `color-mix()` 回退（支持嵌套 `var(--a, var(--b))` 与 `border` 等简写行内替换；首色权重 `< 50%` 时取第二色，若选中色为 `transparent` 则对边框/描边/文字属性回退有效色、对非渐变背景属性回退 `var(--p-s2)` 以防字底同色隐形）、postcss-preset-env 降级与
   lightningcss 压缩；标准版追加 `src/styles/legacy-webview.css` 的几何与无 `:is()` `data-legacy-flex-gap` 间距回退（含矮屏/横屏抽屉高度复位及全宽折行子项 `margin-left: 0`），TV 版则仅追加针对共享启动动画与使用协议的精简 Chrome 60 回退（`TV_COMPATIBILITY_CSS`，涵盖 `box-sizing`、`body` 边距、`.hg-launch-mark`/`.hg-launch-wordmark` 尺寸回退及 `.hg-agreement-*` `data-legacy-flex-gap` 回退，TV 自身布局回退仍由 `src/tv/tv.css`、`src/tv/player/player.css` 与 `src/tv/search/search.css` 维护），不向 TV 产物混入标准版样式。标准入口
   `src/main.tsx` 与 TV 入口 `src/tv/bootstrap.tsx` 都在首个成功 commit 调
   `markStartupReady()` 解除看门狗；协议未签署不算启动失败。
7. 冷启动无闪烁链路：原生窗口/系统启动屏（`tauri.conf.json`、`patch-android-splash.mjs`、
   `patch-ios-splash.mjs`）、`index.html` 的 `html[data-hg-launching]` 背景锁与 `.hg-launch`
   统一固定为 `#071218`，阻止外链 CSS 在 React 挂载前把 `body` 刷成亮色 `#eeece7` 或暗灰底。
   `StartupGate` 首帧独占提交合成线程动画，下一帧再并发挂载已分离 `Feed`/`hls.js` 的业务壳，
   待入场时间满足且底层界面提交（`contentReady` 或超时兜底）后再释放 `data-hg-launching`、同步
   `meta[name="theme-color"]` 并淡出覆盖层。
8. 移动端登录弹层等输入弹层通过 `Sheet` 的 `avoidNativeKeyboard` 统一避让软键盘。在 Android 上，
   `scripts/patch-android-splash.mjs` 生成的 `MainActivity` 额外用原生窗口的输入法边距和 WebView
   实际位置计算底部遮挡量写入 `--native-ime-overlap`（窗口已缩小的部分不重复预留，键盘收起后清除），
   配合 `data-avoid-native-keyboard="true"` 让弹层在键盘上方滚动；在 iOS 与鸿蒙等未注入
   `--native-ime-overlap` 的移动端，`LoginModal`（与 `SourceSelect` 等）同样开启 `avoidNativeKeyboard`，
   在安全区底距基础上复用 `DialogFrame` 的 `ResizeObserver` 缩高滚动兜底，将裁切的已聚焦输入框滚回可见区。
   TV 版及未声明 `avoidNativeKeyboard` 的普通弹层不启用这条路径。
9. Android 标准版应用内更新：[`updater/android.rs`](../../src-tauri/src/updater/android.rs)
   承接 [`updater.rs`](../../src-tauri/src/updater.rs) 的 `download_android_update`；命令仅接收界面已展示的标签和进度通道；后台重新从官方 GitHub 获取正式
   Release，在标签仍相同且高于当前版本时匹配本机 ABI。元数据必须含有效大小和 SHA-256，下载只访问
   GitHub 官方资产及其受限的 HTTPS 重定向目标。校验通过后原子写入私有缓存
   `updates/hghubx-android-update.apk`；支持取消，启动和清缓存时清除旧包。
   [`patch-android-splash.mjs`](../../scripts/patch-android-splash.mjs) 配置独立且不导出的
   `FileProvider`；仅通过无参 `installCachedUpdate()` 检查这个固定文件的包名、签名与更高版本号，
   将单个 URI 以只读授权交给系统安装器。首次授权后返回应用会重新检查；用户仍须确认安装。
   `com.hghubx.app` 和 `com.hghubx.tv` 的安装包不能互用。
10. Android TV 版应用内一键更新：[`src-tauri/src/updater.rs`](../../src-tauri/src/updater.rs) 与
   [`src-tauri/src/api/update.rs`](../../src-tauri/src/api/update.rs) 提供 `check_update`
   （`edition="tv"` 时检索本仓库 `tv-v*` 或含 `HGhubX-TV_*.apk` 的正式 Release，并按设备架构挑选
   APK 及提取 `size`/`sha256`）、`download_tv_update` 与 `cancel_tv_update`。下载目标固定限制为
   `https://github.com/zxsos/HGhubX/releases/download/<tag>/HGhubX-TV_*.apk`，仅内置 2 个精简加速前缀
   （`gh-proxy.com`、`ghfast.top`）与官方 `github.com` 互为自动回退，流式校验 ZIP/APK 魔数、预期字节数
   与 SHA-256 摘要后原子写入 `<app_cache_dir>/updates/hghubx-tv-update.apk`（启动与清理缓存时自动清除旧包）。
   [`scripts/patch-android-tv.mjs`](../../scripts/patch-android-tv.mjs) 写入 `REQUEST_INSTALL_PACKAGES`
   与仅暴露 `cacheDir/updates/` 的 `FileProvider`（[`hghubx_tv_file_paths.xml`](../../src-tauri/tv/android/res/xml/hghubx_tv_file_paths.xml)）；
   [`src-tauri/tv/android/MainActivity.kt`](../../src-tauri/tv/android/MainActivity.kt) 在 WebView 上注入无参桥接
   `HGhubXTvInstaller.installCachedUpdate()`，Android 8.0+ 未授权时跳转 `ACTION_MANAGE_UNKNOWN_APP_SOURCES`
   并在 `onResume` 返回后自动调起系统安装器。前端状态与交互见 [`src/tv/updater.ts`](../../src/tv/updater.ts)、
   [`src/tv/TvApp.tsx`](../../src/tv/TvApp.tsx) 与 [`src/tv/SettingsPage.tsx`](../../src/tv/SettingsPage.tsx)「关于」分组。
11. Android 标准版从文件管理器接收 JSON 视频源或订阅文件：Manifest 声明 `application/json`、
   `text/json`、`application/*+json` 的 `VIEW` 与单文件 `SEND`，使用系统授予的临时读取权限，
   不申请存储权限。[`SourceFileImports.kt`](../../src-tauri/android/SourceFileImports.kt) 在后台读取，
   拒绝超过 20 MB 的内容，去除 UTF-8 BOM，接受 `hghubx-src://`、`hghubx-bundle://` 或顶层 JSON 对象；
   [`scripts/patch-android-splash.mjs`](../../scripts/patch-android-splash.mjs) 把接收器写入生成的
   `MainActivity`，`onCreate`/`onNewIntent` 都登记。原生按进程保存待处理队列，前端经
   `__HG_SOURCE_IMPORT__.peek()`/`ack(id)` 拉取并在确认完成时消费；文件内容不放进
   `evaluateJavascript`。Activity 重建后同一 Intent 不重复登记，新打开的文件生成新 ID。
12. Android 标准版与 Android TV 局域网发现权限：[`scripts/patch-android-splash.mjs`](../../scripts/patch-android-splash.mjs) 与 [`scripts/patch-android-tv.mjs`](../../scripts/patch-android-tv.mjs) 均幂等注入 `android.permission.CHANGE_WIFI_MULTICAST_STATE`，保障局域网 UDP 发现封包收发。
13. Android 标准版原生 Material Design 3（含 M3 Expressive 2025，默认启用，可在「设置 → 通用 → 界面风格」与经典风格实时切换）、Material You 动态取色（Android 12+，默认开启）与全版本系统栏图标对比度同步（不变量 14 底层限制说明）：
   - [`src-tauri/android/DynamicColorBridge.kt`](../../src-tauri/android/DynamicColorBridge.kt)（仅在 `standardAndroid` 路径下由 [`scripts/patch-android-splash.mjs`](../../scripts/patch-android-splash.mjs) 复制并接入标准版 `MainActivity.kt`，不触碰 Android TV `com.hghubx.tv`）在 Android 12+（`API >= 31`）零额外 Gradle 依赖地读取系统 Monet 完整五组色阶资源（`android.R.color.system_accent1_*`、`system_accent2_*`、`system_accent3_*`、`system_neutral1_*`、`system_neutral2_*`），并在 Android 14+（`API >= 34`）按资源名读取原生 Material 3 深/浅 28 项语义角色（`schemeDark`/`schemeLight`，覆盖 `primary`/`secondary`/`tertiary`/`error` 及对应 `on-*` 与容器角色、五级 `surface_container_*`、`on_surface*`、`outline`/`outlineVariant` 等，自动继承系统对比度档位与单色/高饱和壁纸风格），在 `< API 31` 时返回 `{"supported":false}`；通过 `AppBridge` 暴露同步方法 `window.__HG_ANDROID__.getDynamicColorPalette()` 与 `setSystemBarTheme(dark)`；`DynamicColorBridge` 按进程一次性缓存 API 34+ 语义色资源 ID 并按原始 RGB 整数数组缓存与 diff 快照（`onStop`/`onConfigurationChanged` 标脏，色板未变时不重做十六进制格式化/JSON 构建与 `evaluateJavascript`），`MainActivity` 通过 `attachWebViewBridges()` 按 `WebView` 实例单次挂载 4 个 `@JavascriptInterface` 桥接（不再在 `pushInsets` 重复注册或于冷启动/80ms 延时重复拉取推送色板），仅在首次挂接、`onResume`（标脏后）与 `onConfigurationChanged` 变化时向 WebView 推送 `window.__HG_DYNAMIC_COLOR__` 并派发 `hg:dynamic-color` 事件。
   - **系统栏深浅色图标同步**：`DynamicColorBridge.applySystemBarTheme()` 通过 `WindowCompat.getInsetsController()` 设置 `isAppearanceLightStatusBars = !dark` 与 `isAppearanceLightNavigationBars = !dark`，冷启动遮罩期保持深色 `#071218` + 白色图标，退出全屏沉浸态时按最近主题色恢复；前端 [`src/shared/lib/systemTheme.ts`](../../src/shared/lib/systemTheme.ts) 的 `syncNativeSystemBarTheme()` 在全版本 Android 标准版始终生效（与是否开启 Material You 无关），并在 `LaunchAnimation` 释放遮罩、主题切换及切回前台（`visibilitychange`）时同步。
   - **Android 原生 MD3 与经典风格切换及 Material You 能力门控**：[`src/shared/lib/dynamicColor.ts`](../../src/shared/lib/dynamicColor.ts) 暴露 `isAndroidMd3Supported()`（`!isTvEdition() && isAndroid && !isHarmony`）、`isAndroidMd3Enabled()`（`isAndroidMd3Supported() && currentUiStyle === "md3"`）、`useAndroidMd3Enabled()` 与 `setAndroidUiStyle()`。标准版 Android 默认启用 Material 3（存储键 `hghubx_android_ui_style_v1`，`md3` / `classic`，未写键时默认为 `md3`），并仅在标准版 Android 的「设置 → 通用」展示「界面风格」（`Material 3` / `经典`）分段切换（`Settings.tsx` 与 `settingsSearch.ts` 按 `androidUiStyleSupported` 门控）；选择 `md3` 时为 `<html>` 附加 `theme-md3` 与 `theme-dynamic` 并写入 `data-md3-color="wallpaper" | "baseline"`，按需加载 `assets/md3-<hash>.css` 与 `MdRipple`；切至 `classic` 时实时移除 `theme-md3`、`theme-dynamic`、`data-md3-color` 与全部内联动态属性，回退纯原版 iOS 视觉与配色（含返回箭头、开关、加载圈、玻璃底栏与平板导航布局即时切换），收起设置页与搜索中的 Material You 动态取色子项（本地已保存的动态取色/风格/标准偏好保持不变，切回 `md3` 时自动恢复），且冷启即处于 `classic` 时不下载 `assets/md3-*.css`、不加载 `MdRipple`/`mcu` 分包、不执行冷启与切回前台的 Monet 色板 JNI 拉取（非 Android 平台与 Android TV 保持 100% 原样，自动移除全部类名、`data-md3-color` 与内联动态属性，且永不加载 `@material/material-color-utilities` 分包）：
     - **壁纸动态取色（`data-md3-color="wallpaper"`）**：仅 Android 12+（`API 31+`）具备系统 Monet 壁纸色阶能力，由 `dynamicColor.ts` 按原生能力探测门控（经绑定对象直调 `window.__HG_ANDROID__.getDynamicColorPalette()`，避免 WebView `@JavascriptInterface` 脱绑定异常）；[`Settings.tsx`](../../src/features/settings/Settings.tsx)「通用」分组与 [`settingsSearch.ts`](../../src/features/settings/settingsSearch.ts) 仅在 `dynamicColorSupported` 为真时展示和检索「Material You 动态取色」开关（默认开启，存储键 `hghubx_dynamic_color_v1`，显式关闭写入 `"0"`），并在开启后展示「色彩风格」（`hghubx_dynamic_color_style_v1`，默认 `TonalSpot`，9 种）与「色彩标准」（`hghubx_dynamic_color_spec_v1`，默认 `SPEC_2025`，可选 `SPEC_2021`/`SPEC_2025`），经 [`SourceSelect.tsx`](../../src/features/settings/SourceSelect.tsx) 锚定菜单实时热更新。当设备提供 Android 14+ 原生 `schemeDark`/`schemeLight` 时，前端先依据 `onSurface`/`surface`、`primary`/`onPrimary` 等 WCAG 亮度比反推系统对比度档位（`0`/`0.5`/`1.0`）：冷启动优先命中本地缓存 `hghubx_dynamic_color_cache_v1`（按 `<seed>:<style>:<spec>:<darkContrast>:<lightContrast>` 缓存全套 49 项深/浅语义角色）或直接先同步应用 Android 14+ 原生 28 项语义角色与 Monet 色阶实现零闪烁，仅在缓存未命中时按需动态 `import("@material/material-color-utilities")` 补齐完整角色（默认「`TonalSpot` + `SPEC_2025`」保留原生 28 项并补齐 `inverse*`/`*Fixed*` 等，切换其他风格或 `SPEC_2021` 沿用反推系统对比度生成对应方案）并写回缓存。
     - **官方基线回退（`data-md3-color="baseline"`）**：当用户关闭「Material You 动态取色」开关或运行于 Android 11 及以下（`API < 31`）时，直接使用内置预计算的 Google MD3 官方基线方案（种子色 `#6750A4`、`TonalSpot` + `SPEC_2025`、`contrastLevel: 0`）同步写入完整深/浅色令牌，首帧零闪烁且无需加载 `mcu` 分包，保持标准版 Android 全版本统一原生 Material 3 外观。
     - **完整 49 项官方 `--md-sys-color-*`、系统令牌与 `MdRipple`**：`dynamicColor.ts` 在深浅双模式下均按 MD3 阶梯映射五级色调表面（`--p-canvas`/`--p-bg` → `surface`，`--p-s1`～`--p-s4` → `surface-container-low`～`highest`），经 OKLab 保彩度明度调节与 WCAG 2.1 多表面（`[bg, s1, s2, s3, s4]`）对比度校验，同步输出全部 49 项官方 `--md-sys-color-*` 角色、`--p-*`、`--md3-*`（区分 `--md3-ease-emphasized` 与 `--md3-ease-standard`）、常驻暗底视频/相机/坐姿控制台 Monet 变量（`--dyn-video-*`）与 `meta[name="theme-color"]`；[`src/styles/md3-tokens.css`](../../src/styles/md3-tokens.css) 在 `@layer components` 的 `html.theme-md3` 作用域内提供官方形状（`--md-sys-shape-corner-*`）、15 级字阶（`--md-sys-typescale-*`）、标准/强调缓动与 M3 Expressive 弹簧物理动效（`cubic-bezier` 基线配合 `@supports (animation-timing-function: linear(0, 1))` 渐进增强）、六级阴影（`--md-sys-elevation-level0`～`5`）及状态层透明度（`--md-sys-state-*`）；[`src/shared/ui/md3/MdRipple.tsx`](../../src/shared/ui/md3/MdRipple.tsx) 的 `installMd3RippleDelegation()` 仅在标准版 Android 上于 `document` 注册单个被动 `pointerdown` 事件委托（按钮经 `data-md3-ripple`、底栏经 `data-md3-ripple-for="md3-nav-indicator"` 声明），仅在活跃按压期间懒挂载 `.md3-ripple-host` 与临时 `pointermove`/`pointerup` 监听，并以纯 CSS `@keyframes`（`md3-ripple-scale` + `md3-ripple-fade-in`，零 `offsetWidth` 同步强排）驱动按压点扩散波纹（含触控滚动防误触延迟、`prefers-reduced-motion` 静默淡入与 `forced-colors` 隐藏，非 Android 与 TV 端零 DOM 节点、零监听器），同时维持视频画布纯黑与 `#071218` 启动遮罩不受影响。
     - **原生 MD3 / M3 Expressive 导航、控件、弹层、表面与反馈层（独立按需样式资产）**：[`vite.config.ts`](../../vite.config.ts) 的 `androidMd3CssAssetPlugins()` 在 `legacyCss` 之后将 6 份 `html.theme-md3` 严格隔离的分层样式表（全部 Chrome 66+ 安全、零 `:has()`/`:is()` 与零模糊回读；构建期按 `style-*.css` 实测 `@layer base`/`components`/`utilities` `:not(#\#)` 深度对齐）合并编译为独立资产 `assets/md3-<hash>.css`（开发期经 [`src/styles/md3.css`](../../src/styles/md3.css) 按序引入），由 [`runtimeDiagnostics.ts`](../../src/shared/diagnostics/runtimeDiagnostics.ts) 的 `ensureAndroidMd3Styles()`（冷启仅在 `readAndroidUiStyle() === "md3"` 时调用）与 [`dynamicColor.ts`](../../src/shared/lib/dynamicColor.ts) 按需注入 `<link data-hg-md3="1">`，使非 Android 平台、TV 端及选择 `classic` 风格的 Android 设备冷启对 MD3 样式保持零字节下载与零规则解析开销：
       - [`src/styles/md3-chrome.css`](../../src/styles/md3-chrome.css) 与 [`src/styles/md3-controls.css`](../../src/styles/md3-controls.css) 实现通栏底部导航栏与平板 80px 左侧导航轨（`64×32px`/`56×32px` 激活胶囊、视频页保持 `--dyn-video-*` 暗底）、64dp 无底线顶栏、52×32 MD3 开关、圆角形变按钮、描边分段按钮、48dp 主页签、筛选芯片、描边输入框与 56dp 搜索栏。
       - [`src/styles/md3-overlays.css`](../../src/styles/md3-overlays.css) 配合 [`src/shared/ui/ios/overlays.tsx`](../../src/shared/ui/ios/overlays.tsx) 与 [`src/shared/ui/ui.tsx`](../../src/shared/ui/ui.tsx)（`ConfirmDialog` 的 `data-confirm-dialog="true"`）将居中模态框对齐为无边框 `28px` 圆角 `surface-container-high` 基础对话框（确认框隐藏冗余右上关闭键并采用右对齐文本按钮，严格保留居中弹层安全区/软键盘 `max-height` 上限）；窄竖屏底部弹层采用贴底全宽 `28px 28px 0 0` `surface-container-low` 模态底板与 `32×4px` 拖拽条（横屏与平板侧边抽屉几何保持不变）；下拉与排序菜单统一为无边框 `12px` `surface-container` 菜单与 `48px` 通栏选项（保留 `data-overlay-popup` 焦点与 `Escape` 契约）。
       - [`src/styles/md3-surfaces.css`](../../src/styles/md3-surfaces.css) 将设置分组（含语言、播控定制、播放设置底板、局域网后台开关与关于信息列表）转为 M3 Expressive 分段设置卡（外框透明无 1px 分隔线、`2px` 间距、首/中/末/单项 `20px 20px 4px 4px` / `4px` / `4px 4px 20px 20px` / `20px` 圆角、`surface-container-low` 并在弹层内升至 `surface-container`，剥离设置行 36px 圆形色底为裸 `24px` 图标，平板宽屏主从分类栏采用胶囊激活态，保留用户圆形头像）；统一常规/账号/专题/排行/视频源/更新/关于卡片为无边框色调表面与 `12px`/`16px` 圆角、以状态层替代海报与卡片的缩放按压，并将更新/原创/新片/热播/评分角标收口至 MD3 语义容器与 `--dyn-video-*` 暗底高对比令牌（同时为 `.duo-seated-deck` 与 `.tv-sync-camera` 绑定暗底 MD3 令牌，保持坐姿控制台深色契约不受影响）。
       - [`src/styles/md3-feedback.css`](../../src/styles/md3-feedback.css) 与 [`src/shared/ui/ios/effects.tsx`](../../src/shared/ui/ios/effects.tsx) 提供 MD3 2024/2025 16px 胶囊滑块与带容器色缺口的 4×36px 竖条手柄（播放器进度条保持 `--dyn-video-*` 暗底样式）、`4px` 圆角通栏 `inverse-surface` Snackbar（线路切换富卡片保留延迟语义色）、标准 Android 专属的 SVG 变弧长 `CircularProgressIndicator`（非 Android 与 TV 保持原 CSS `<span>` 加载圈）、`40×40px` 悬浮圆形下拉刷新指示器与 `12px` 圆角无缩压 `primary-container` 小型 FAB（回顶/回底按钮，复用 `<Button>` 自带 `<MdRipple />`）。
14. Android 标准版原生通知栏播放卡片与后台音频保活（仅标准版 `com.hghubx.app`，不触及 Android TV `com.hghubx.tv`）：[`src-tauri/android/MediaPlaybackService.kt`](../../src-tauri/android/MediaPlaybackService.kt) 仅使用 Android 系统框架 `android.media.session.MediaSession`、`Notification.MediaStyle` 与 `NotificationChannel`（零额外 Gradle/Maven 依赖），由 [`scripts/patch-android-splash.mjs`](../../scripts/patch-android-splash.mjs) 仅在标准版下复制至生成工程，幂等补齐 `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_MEDIA_PLAYBACK`、`POST_NOTIFICATIONS` 与不导出的 `.MediaPlaybackService`（`foregroundServiceType="mediaPlayback"`），并在 `MainActivity` 暴露 `__HG_ANDROID__.updateMediaSession`、`clearMediaSession`、`setBackgroundPlayActive`、`requestNotificationPermission` 及回传 `hg:media-action` 事件。前端所有 `@JavascriptInterface` 调用必须以桥接对象为接收者直调（禁止解构脱敏函数引用，避免 Chromium Gin JavaBridge 抛 `TypeError: Illegal invocation`），且 `syncNativeBgActive` 仅在调用成功后更新去重状态。[`mediaSession.ts`](../../src/features/playback/mediaSession.ts) 依托系统 `PlaybackState` / `AVSession` 速率外推，稳态播放期跳过未偏离（`< 1.5s`）的周期心跳，仅在状态/元数据/倍速/跳转或大漂移时同步，纯进度纠偏/跳转向 Android 发送精简 `positionOnly` 载荷，`MediaPlaybackService` 对元数据（含封面位图版本）、通知栏按钮/文案、前台状态与 `PlaybackState` 分层差量更新——已处于前台时仅在通知内容变化时用 `NotificationManager.notify()` 原地更新而不再重复重建 `MediaMetadata`/位图/`Notification` 或调用 `startForeground()`。服务在 API 29+ 以 `FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK` 启动前台（对 API 31+ `ForegroundServiceStartNotAllowedException` 与 `SecurityException` 兜底不崩；开启后台播放切集/切条缓冲期间提供 4 秒前景宽限期再退非前景，持续暂停 10 秒后自动停服并释放 `MediaSession` 防止常驻泄漏，并在 API 26+ 为「播放 / 上一个 / 下一个」动作使用 `PendingIntent.getForegroundService`）、所有 `PendingIntent` 均带 `FLAG_IMMUTABLE`、通知渠道名与按钮标签由前端 `tr()` 按当前应用语言下发（不维护原生局部多语表）、`ACTION_AUDIO_BECOMING_NOISY` 在 API 33+ 以 `Context.RECEIVER_NOT_EXPORTED` 注册并在 `onDestroy` 注销、不向 `AudioManager` 重复申请音频焦点（音频焦点完全交由同进程 Chromium WebView 内置的 `AudioFocusDelegate` 统一管理，避免静音/取消静音或播停切换时双客户端互相驱逐触发 `AUDIOFOCUS_LOSS (-1)` 导致无提示暂停），并在后台线程按 `<= 256 KB` / `<= 256px` 上限解码封面位图。由于 `WryActivity.onPause()` 默认调用 `mWebView.onPause()` 且 `onStop()` 隐藏窗口可能瞬时暂停 `<video>`，仅当 `backgroundPlayActive` 为真时 `MainActivity.onPause()` 与 `onStop()` 在父类调用后立即恢复 WebView 并经单调令牌 `scheduleBackgroundResume()` 在 `80ms`/`260ms` 补派 `hg:media-action` `bg_resume`（`onResume`/`onDestroy` 及关闭后台播放时立即失效；`dispatchMediaAction` 对 `play`/`toggle` 同样先唤醒 WebView），前端按 `isVideoPlayWanted` 守卫仅在非显式暂停时恢复后台音频（`document.hidden` 仍正常暂停 GPU 画布并重置画质增强探测窗口）；在后台经通知栏、锁屏、蓝牙或拔耳机显式暂停（或非播放意图超时 4.5 秒）时，前端立即清零 `bgKeepAlive` 并释放会话、`clearMediaSession()` 与 `setBackgroundPlayActive(false)` 停服并调用 `wv.onPause()` 让 WebView 干净休眠（同时避开 `webViewKeptResumedForPip` 自动画中画手势过渡），关闭后台播放或销毁 Activity / `onTaskRemoved()` 时彻底清理前台服务与会话。
15. Android 标准版原生自动画中画（仅标准版 `com.hghubx.app`，不触及 Android TV `com.hghubx.tv`）：[`src-tauri/android/PictureInPictureHelper.kt`](../../src-tauri/android/PictureInPictureHelper.kt) 仅使用 Android 系统框架 `PictureInPictureParams`、`RemoteAction`、`Rational` 与 `Icon`（零额外 Gradle/Maven 依赖，API 26/31 路径独立隔离以兼容 `minSdkVersion=24`），由 [`scripts/patch-android-splash.mjs`](../../scripts/patch-android-splash.mjs) 仅在标准版下复制至生成工程，幂等为 `MainActivity` 补齐 `android:supportsPictureInPicture="true"` 与 `android:configChanges`（确保含 `orientation|screenSize|smallestScreenSize|screenLayout`），并在 `AppBridge`（`window.__HG_ANDROID__`）暴露 `isPipSupported()`、`isInPipMode()`、`updatePipState(json)`、`clearPipState()` 与 `enterPictureInPicture()`（前端经 [`src/features/playback/nativePip.ts`](../../src/features/playback/nativePip.ts) 均以 `bridge` 为接收者直调，防止 Gin JavaBridge 脱敏报错隐藏设置开关；`isNativePipActive()` 对每个桥接实例仅首查一次原生状态并结合 `hg:native-pip` 与捕获阶段 `visibilitychange` 同步，`syncNativePipState()` 通过 `ResizeObserver` 缓存视频框并按摘要去重，且 `mediaSession.ts` 纯进度心跳不再重复触发同步）。宽高比严格夹紧在 `[0.419, 2.389]`（位于 Android 法定 `[100/239, 239/100]` 内，非法值回退 `16:9`），小窗 `RemoteAction` 按钮（上一条/播停/下一条，最多 3 个）采用系统媒体图标、前端 `tr()` 文案、`PendingIntent.FLAG_UPDATE_CURRENT | FLAG_IMMUTABLE` 与动态 `BroadcastReceiver`（API 33+ 使用 `Context.RECEIVER_NOT_EXPORTED`，`onDestroy` 注销），点击直接复用 `hg:media-action` 桥接。Android 12+（API 31+）随状态实时设置 `setAutoEnterEnabled(enabled && playing)`、`setSeamlessResizeEnabled(true)` 与窗口坐标 `sourceRectHint`（`applyParams` 与 `enterPip` 带 `sourceRectHint` 抛异常时自动回退一次无 `sourceRectHint` 重试，最终失败仅记录无隐私的异常类名与布尔状态，符合不变量 10）；Android 8–11（API 26–30）在 `onUserLeaveHint()` 条件满足时调用 `enterPictureInPictureMode(params)`；首页根层级返回退后台（`AppBridge.moveToBackground()` 与 `activityBackCallback`）统一经 `moveToBackgroundOrPip()` 在 `pipHelper.shouldAutoEnterPip()` 为真时优先进入原生画中画，不满足或失败时再回退 `moveTaskToBack(true)`（所有系统调用均包 `try/catch` 防 OEM 权限拒绝崩溃）。`MainActivity.onPause()` 在处于画中画、`pipHelper.shouldAutoEnterPip()` 已就绪（防止未开「后台播放」时手势上滑/切多任务触发 `WryActivity.onPause()` 提前暂停 `<video>` 把 `setAutoEnterEnabled` 刷回 `false` 导致自动画中画落空；若最终未进入画中画则由 `onStop()` 清除标记并暂停 WebView）或后台播放期间恢复 WebView 以保持画面流畅渲染；`onPictureInPictureModeChanged` 与 `onStop` 去重派发 `hg:native-pip`（`{ active, dismissed }`，按 `!lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)` 判定主动关闭画中画），只要已退出画中画（无论 `backgroundPlayActive` 真假）均清除 `webViewKeptResumedForPip = false` 防止后续后台暂停被误拦导致 WebView 永不休眠；关闭画中画且未开启「后台播放」时待 JS 暂停回调完成后再暂停 WebView，若开启「后台播放」且仍具播放意图则无缝延续后台音频并经 `onStop()` 兜底 `bg_resume`。**能力门控（不变量 14 底层限制说明）**：因 Android 8+ 原生 Activity 级自动画中画依赖 `PackageManager.FEATURE_PICTURE_IN_PICTURE` 与 `Activity.setPictureInPictureParams`/`enterPictureInPictureMode` 宿主接口，而 iOS WKWebView（仅支持全屏 AVPlayer 系统画中画，无跨退桌面自动托管内联 `<video>` 的应用级桥接）、HarmonyOS ArkWeb 与桌面壳层不存在同等原生自动画中画能力，「设置 → 播放 → 自动画中画」及对应设置搜索词条统一由 `isNativePipSupported()` 按运行期系统能力门控展示（偏好键 `hghubx_auto_pip_v1` 默认开启，用户可显式关闭）。
16. **全黑媒体与扫码界面的系统栏图标自适应（Android 与 HarmonyOS 共享）**：[`src/shared/lib/systemTheme.ts`](../../src/shared/lib/systemTheme.ts) 提供基于唯一令牌引用计数的 `retainDarkSystemBarSurface()`，当移动端处于全黑视频舞台（[`App.tsx`](../../src/app/App.tsx)：首页视频流根页、栈顶 `feed` 播放页或沉浸全屏）或全屏扫码取景层（[`TvQrSyncModal.tsx`](../../src/features/settings/TvQrSyncModal.tsx) 的 `.tv-sync-camera`）时，即使全局处于浅色主题也临时将原生状态栏与导航栏图标同步为浅色（`dark = true`），并在离开、切换页签、压栈打开亮色子页或关闭扫码层后自动还原文档主题；Android `MainActivity.onConfigurationChanged()` 同步重申 `DynamicColorBridge.applySystemBarTheme(window, lastSystemBarDark)`，防止旋转、折叠展开或系统主题切换后图标对比度漂移。

### HarmonyOS（自签版）

1. Rust 侧通过 `#[cfg(all(target_os = "linux", not(target_env = "ohos")))]` 排除桌面 WebKitGTK、GStreamer loopback、GNOME `gsettings` 代理与桌面深链/单实例依赖，通过 `#[cfg_attr(target_env = "ohos", tauri::ohos::entry_point)]` 注册入口并在 `api/update.rs` 的 `open_url` 中 `await` 异步 opener；媒体 `LOCAL_ORIGIN` 与前端 `LOCAL` 对齐为 `hg://localhost`，更新检查 `asset_rank` 匹配 `.hap`。在 `src-tauri/src/lib.rs` 中注册 `OpenHarmonyApp::on_back_press_intercept`，并经 `set_back_intercept` 命令按前端导航/弹层状态动态开关拦截：有弹窗、全屏、子页或非首页时拦截并向 WebView 派发 `hg:ohos-back`，位于首页根层级且无覆层时返回 `false` 交回鸿蒙系统退后台。
2. 前端 `src/shared/api/api.ts` 按 `OpenHarmony|HarmonyOS|ArkWeb` 识别 `isHarmony` / `platform = "harmony"`，手持设备共用移动端触屏界面，且首启协议页隐藏退出按钮（与 iOS 一致）；`src/shared/lib/back.ts` 统一订阅 Android 的 `hg:android-back`/Tauri `app|back-button` 与 HarmonyOS 的 `hg:ohos-back`，同时移动壳所有非 `feed` 子页与无源设置页经 `useEdgeSwipeBack` 支持左缘右滑跟手返回；启用时该层带 `data-edge-back-active`，页内 `useTabSwipe` 在其左缘 36px 热区内起手时让出手势，避免返回与切换分类同时触发，且拖动锁定时临时为紧邻下层的 `.ios-layer-hidden` 节点附加 `data-edge-reveal` 露出上一页预览，松手提交或回弹结束后立即清除（保持被覆盖层 `pointer-events: none` 与 `inert` 不变）。
3. 主线 `src-tauri/Cargo.toml` 与 `Cargo.lock` 保持官方 crates.io Tauri 2 稳定依赖；仅在 [`.github/workflows/release.yml`](../../.github/workflows/release.yml) 的 `harmonyos` job 中由 [`scripts/patch-ohos-cargo.mjs`](../../scripts/patch-ohos-cargo.mjs) 临时切换 OpenHarmony Tauri 分支、剥离桌面更新器并锁定 `ohos-*` 绑定 crate，构建未签名 `HGhubX_<ver>_ohos_arm64_unsigned.hap` 随标准版 Release 一并发布（由用户自签侧载安装）。
4. 原生屏幕方向与沉浸系统栏：前端 `setMobileOrientation` / `setMobileImmersive` 分别调用 Tauri 命令 `set_orientation`（[`src-tauri/src/api/platform.rs`](../../src-tauri/src/api/platform.rs)）与 `set_immersive`（[`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs)），在 `target_env = "ohos"` 委托给 [`src-tauri/src/ohos_window.rs`](../../src-tauri/src/ohos_window.rs)（并在 `lib.rs` 的 `setup` 中通过 `ohos_app.register_plugin(ohos_window::WindowBridgePlugin)` 声明插件契约）经 `@ohos-rs/ability` 异步桥接调用由 [`scripts/patch-ohos-project.mjs`](../../scripts/patch-ohos-project.mjs) 注入 `entry_mobile` 与 `entry_desktop` 的 `WindowBridgePlugin`（`hghubx.window`；脚本通过 `import.meta.url` 与当前目录回退定位 `src-tauri/gen/ohos`，兼容 CI 在 `src-tauri/` 下执行）：`set-orientation` 横屏切换为 `window.Orientation.AUTO_ROTATION_LANDSCAPE`，退出横屏时先切 `PORTRAIT` 并以单调令牌在 450ms 后恢复 `AUTO_ROTATION_RESTRICTED`（尊重系统旋转锁）；`set-immersive` 通过 `setWindowSystemBarEnable` 隐藏/恢复状态栏与导航栏，并尽力调用 `setSpecificSystemBarEnabled('navigationIndicator', !enabled)` 同步底部手势条；所有 `@ohos.window` 调用均以 `try/catch` 兜底，避免在 2in1/PC、悬浮窗或分屏模式下因 `BusinessError` 中断播放。
5. 原生触觉反馈：非 PC 鸿蒙手持设备经 [`src/shared/lib/haptics.ts`](../../src/shared/lib/haptics.ts) 调用 `trigger_haptic`（校验类型/强度并将时长夹紧至 `1..=80 ms`、振幅夹紧至 `1..=255`），后端 [`src-tauri/src/ohos_haptic.rs`](../../src-tauri/src/ohos_haptic.rs) 于 `lib.rs` 的 `setup` 登记 `HapticBridgePlugin`（`hghubx.haptic`）并异步调用 ArkTS `vibrate`；[`scripts/patch-ohos-project.mjs`](../../scripts/patch-ohos-project.mjs)（兼容在 `src-tauri` 目录或仓库根目录执行）为各 entry 注入独立 `HapticBridgePlugin.ets`、在 `EntryAbility.ets` 登记 `LazyPlugin` 并在 `module.json5` 幂等补齐 `ohos.permission.VIBRATE`，ArkTS 侧经 `@kit.SensorServiceKit` `vibrator.startVibration` 优先播放预置触觉（`haptic.effect.soft`/`sharp`/`hard` + `intensity`），不支持时回退定时振动，无马达或受限时静默返回不抛未捕获异常。
6. 零桥接局域网互联：[`src-tauri/src/source/lan/`](../../src-tauri/src/source/lan/mod.rs) 仅依赖标准库、`tokio`、`socket2` 与 Unix `libc::getifaddrs`，在 `target_env = "ohos"` 上无需任何 ArkTS 原生桥接即可完整支持三层发现、加密互传、状态同步与跨屏播放接力。
7. 原生诊断日志分享与另存为：[`src-tauri/src/playback_log.rs`](../../src-tauri/src/playback_log.rs) 在 `target_env = "ohos"` 经 `register_ohos_share(&ohos_app)` 于 [`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) `setup` 阶段幂等登记 `ShareBridgePlugin`（`hghubx.share`），使 ArkTS `BridgeHost.configurePlugins()` 激活由 [`scripts/patch-ohos-project.mjs`](../../scripts/patch-ohos-project.mjs) 注入的 `ShareBridgePlugin.ets`；调用 `share-file` 时使用 `BridgeCallOptions::for_user_interaction()` 避免用户在系统分享或 `DocumentViewPicker.save` 另存为弹窗停留超过默认 15 秒触发超时。
8. 原生系统深浅色与系统栏图标色联动：上游 `@ohos-rs/ability-plugin-webview` 声明 ArkWeb `Web` 组件时未调用 `.darkMode(WebDarkMode.Auto)`，ArkWeb 默认处于 `WebDarkMode.Off`，导致网页内 `matchMedia("(prefers-color-scheme: dark)")` 恒为 `false`。因此 [`scripts/patch-ohos-project.mjs`](../../scripts/patch-ohos-project.mjs) 在 `EntryAbility.onCreate()` 显式幂等调用 `setColorMode(COLOR_MODE_NOT_SET)` 并将冷启动 `setWindowSystemBarProperties` 图标色由 `#FF000000` 调整为 `#FFFFFFFF`（匹配 `#071218` 深色启动遮罩）；[`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 与 [`src-tauri/src/ohos_window.rs`](../../src-tauri/src/ohos_window.rs) 暴露 `system_theme`（读取 `OpenHarmonyApp::config().color_mode`）、`set_system_bar_theme` 并在 `on_window_event` 捕获 `WindowEvent::ThemeChanged` 广播 `hg:system-theme`；前端 [`src/shared/lib/systemTheme.ts`](../../src/shared/lib/systemTheme.ts) 在 [`src/main.tsx`](../../src/main.tsx) 启动即初始化（覆盖未签署协议首启与已签署主壳）、切回前台（`visibilitychange`）复核，并由 [`LaunchAnimation.tsx`](../../src/app/startup/LaunchAnimation.tsx) 释放 `data-hg-launching` 与 [`store.tsx`](../../src/shared/model/store.tsx) `applyTheme()` 经 `WindowBridgePlugin` 的 `set-system-bar-theme` 同步状态栏/导航栏图标色（深色 `#FFFFFFFF`、浅色 `#FF000000`）与窗口底色（`#FF121212` / `#FFEEECE7`，API 20+ 同步容器底色），退出沉浸全屏播放时亦按最近主题色恢复系统栏图标色。
9. 原生播控中心卡片与后台音频保活：[`src-tauri/src/ohos_media.rs`](../../src-tauri/src/ohos_media.rs) 在 [`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) `setup` 阶段通过 `ohos_media::register(&ohos_app, app.handle().clone())` 注册 `MediaBridgePlugin`（`hghubx.media`，`REQUIRED_CONTEXTS = &[BridgeContextRequirement::Ability]`），承接共享 Tauri 命令 `sync_native_media_session` 与 `clear_native_media_session`；[`scripts/patch-ohos-project.mjs`](../../scripts/patch-ohos-project.mjs) 向 `entry_mobile` 与 `entry_desktop` 注入 `MediaBridgePlugin.ets`、在 `EntryAbility.ets` 登记 `LazyPlugin`，并在 `module.json5` 幂等补齐 `ohos.permission.KEEP_BACKGROUND_RUNNING` 权限与 `EntryAbility` 的 `"backgroundModes": ["audioPlayback"]`。ArkTS 侧以串行队列与单调操作令牌驱动 `@kit.AVSessionKit`（仅在 `playing === true` 时惰性创建并 `activate()` `avSession.createAVSession(abilityContext, 'hghubx_media', 'video')`、经 `@kit.AbilityKit` `wantAgent` 绑定 `setLaunchAbility`、`setAVMetadata`、`setAVPlaybackState` 并动态绑定 `play`/`pause`/`stop`/`playNext`/`playPrevious`/`seek` 监听），封面仅在 `artworkKey` 变更时经 `@kit.ArkTS` `util.Base64Helper` 与 `@kit.ImageKit` `image.createImageSource(...).createPixelMap()` 解码受限 JPEG 并及时 `release()` 旧 `PixelMap` 与 `ImageSource`（绝不传递原始上游链接、token 或 Cookie）；系统播控按钮指令经 `BridgePluginContext.invokeNativeSync('media-action', ...)` 回调 Rust `BridgePlugin::on_main_thread_event` 并广播 Tauri 事件 `hg:media-action`（`{ action, positionMs, deltaMs }`）至 [`src/features/playback/mediaSession.ts`](../../src/features/playback/mediaSession.ts)。通过 `ApplicationContext.on('applicationStateChange')` 监听应用前后台切换：前台播放期不提前拉起长时任务，仅在开启「后台播放」、处于播放态且进入后台时经 `@kit.BackgroundTasksKit` 申请 `BackgroundMode.AUDIO_PLAYBACK` 长时任务（`startBackgroundTask()` 在 `await buildLaunchWantAgent()` 与 `await startBackgroundRunning()` 后复核 `!disposed && lastBackgroundPlay && lastPlaying && (inBackground || appStateCallback === null)`，配合 `bgStarting` 守卫防止快速退回前台时将长时任务泄漏至前台；受限环境无法注册监听时自动回退直连门控；上游 `@ohos-rs/ability-plugin-webview` 在 `onBackground` 不暂停 ArkWeb 定时器，配合活跃 `AVSession` 与 `audioPlayback` 长时任务即可维持后台音频），回到前台立即停止长时任务，后台切集/缓冲暂停期保留 4 秒宽限再停止长时任务；持续暂停满 10 秒后经单调代次守卫调用 `session.deactivate()` 释放活跃 `AVSession`（短暂停与切集不抖动，恢复播放时自动重新 `activate()`），关闭后台播放、`clear` 与插件 `onClosing`/`onDispose` 时立即注销监听并释放 `AVSession`、`PixelMap` 与后台任务；所有系统 Kit 调用均由 `try/catch` 兜底以兼容 2in1/PC 与悬浮窗环境。**ArkWeb 原生画中画限制（不变量 14 底层限制说明）**：HarmonyOS `@kit.ArkUI` `PiPWindow` 依赖原生 `XComponent` / `AVPlayer` 渲染面，无法直接接管 ArkWeb 内嵌 HTML5 `<video>` 表面，因此 HarmonyOS 端不提供原生 `PiPWindow` 自动画中画入口。

### 共享页面壳几何

`src/styles/ios.css` 的 `.ios-page` 标题栏内容与滚动体统一采用通栏滚动容器（`width: 100%`，保持滚动条贴齐视口右缘）加对称水平内边距（`--ios-page-inset: clamp(18px, 2.4cqi, 32px)`）将内容居中在分层上限 `--ios-content-max` 内：默认目录/列表页 `1720px`、排行榜 `.is-rank-page` `1120px`、图文详情 `.is-post-detail-page` `960px`、设置页 `.ios-settings-page` `1380px`（不支持 `max()` 的旧 WebView 保留 `calc()` 边距回退）。
子页的 `.ios-subpage-header` 外层底色与分隔线铺满页面面板。导航、榜单切换、分类筛选及页内搜索框
与正文列共享同一套对称内边距与安全区变量。
移动壳合并 Android 原生 inset 与 iOS WebView 的 CSS 安全区；标题、内容和浮动底栏按左、右
分别留出内边距，底栏在原生手势区之上，同级滚动页继续留出最后一项的可见距离。移动端底栏（`TabBar`）采用纯合成器沉浸光感液态玻璃胶囊（常规 `--glass-blur` 为深色 `18px`/浅色 `20px` 增艳毛玻璃 + 顶/底镜面高光描边 + `transform/opacity` GPU 光斑 + 液态玻璃滑块，视频页 `14px`、拖动中降为 `10px`，Android 与 HarmonyOS `.plat-android`/`.plat-harmony` 基础模糊为 `8px` 且在压住首页硬件视频或拖动中按 `#240` 关闭 `backdrop-filter` 保留光边与液态滑块，弱透明/高对比/减弱动效自动退回实体样式）；横向拖动或轻弹时，通过直写 `MainTabs` 可见页签容器的 `translate3d` 与底栏胶囊同步跟手滑动（两端带轻微橡皮筋阻尼，预览页签保持 `active={false}` 与 `inert` 不抢跑加载或播放），松手后以 280ms 缓动落位并清零 `transform`；一级根页签采用两阶段离场策略：离开后 4 秒热切窗口内先以纯合成层 `.ios-tab-pane-warm`（`transform: translate3d(-200%, 0, 0); contain: strict; z-index: 0`，保持 `aria-hidden="true"`、同步失焦离开页内焦点，无继承样式重算与重绘）留存在视口外，超过 4 秒或触发页面压栈、`document.hidden`、原生画中画或键盘 `Tab` 时即时降级为 `.ios-tab-pane-hidden`（`visibility: hidden; content-visibility: hidden; contain: strict`）与 `inert`，静止态不常驻合成层；`store.tsx` 将 `NavigationStackCtx`（`useNavigationStack`）与 `NavigationCtx` 拆分，并将首页/分类切页引起的系统栏对比度同步（`120ms` 根页签防抖，全屏与栈页立即同步）与 `ToastHost`/桌面语言栏从根 `App()` 下沉至轻量子桥接，同时为自动切入「我的」的 `syncAccount()` 增加 20 秒同作用域冷却（异常/未知态与手动下拉刷新不受限）；Android MD3 底栏为 `.hg-tabbar` 施加 `contain: layout style paint` 并移除非合成文字/底色逐帧过渡（保留指示胶囊 `transform`/`opacity` 合成动画），`HorizontalShelf` 与 `ScrollEdgeButtons` 复用单次挂载观察器并以 `rAF` 批处理测距，消除切页重排与观察器拆建。
挂到移动壳外的模态框与半屏面板直接读取同一套原生变量和 `env()`，并通过 `<Sheet variant="companion" | "dialog">`（`data-sheet-variant`）配合 [`viewport-layout.css`](../../src/styles/viewport-layout.css) 与 [`legacy-webview.css`](../../src/styles/legacy-webview.css) 在窄竖屏、矮横屏、方屏/平板与书本半折间纯 CSS 切换底部弹层、右侧抽屉或居中模态框，旋转与折叠开合零卸载（见 [viewport-layout.md](viewport-layout.md)）：低高度横屏缩小外边距，
内容过长时在安全区内滚动；竖屏悬浮 `Sheet` 由外层 `.ios-overlay` 单点扣除 `--sab`、右侧横屏/伴随抽屉（`.is-landscape-drawer`/`.is-side-drawer`）由 `.ios-dialog` 单点扣除安全区，弹层内部滚动体保持固定底距而不再重复叠加 `--native-sab` / `env(safe-area-inset-bottom)`；自带内部滚动区的弹层根节点统一声明 `data-sheet-body=""`（由 [`overlays.tsx`](../../src/shared/ui/ios/overlays.tsx) 同步附加 `.ios-dialog-sheet-scroll` 收口滚动与底距，不依赖旧版 WebView 缺失的 `:has()`）。老 WebView 用原生变量与 `@supports not` 几何回退，无需新增布局依赖。
`App.tsx` 的 `LayerBox` 对被压栈覆盖的 `MainTabs` 与非顶层栈页统一使用 `.ios-layer-hidden`（`visibility: hidden; content-visibility: hidden; contain: strict; pointer-events: none; z-index: 0`，仅在容器内存在活跃 `document.pictureInPictureElement` 时退回保留绘制的 `visibility: hidden`），为每层栈页分配递增
`zIndex: 30 + i` 与 `isolate`，同时记录并同步恢复返回时的滚动位置，入场动画结束（`onAnimationEnd` 或 480ms 兜底）后
立即移除 `a-page-in`/`win-page-in` 与左侧过渡边线（`borderLeft`），且 Android 与 HarmonyOS 进入 `feed` 栈页直接跳过变换/透明度入场动画（`Feed.tsx` 对全移动端 Android、HarmonyOS、iOS 均不再挂载关闭微光时的全屏 `blur-3xl` 氛围背景，`ambient-glow.css` 与 `post-player.css` 同步覆盖 `.plat-harmony`）；
`store.tsx` 将页面栈上限控制在 8 层，`.ios-poster-art` 使用 `isolation: isolate` 替代逐卡片 `transform: translateZ(0)`，
防止 Android WebView 与 HarmonyOS ArkWeb 在跳转播放后因合成层、动画节点与瓦片预算溢出出现错层遮盖与闪烁（#240）。

`scripts/test-ui-feedback.mjs` 的同一组几何断言覆盖 320/390px 竖屏、667px 横屏
（模拟左右非对称安全区）、768/1024px 平板、1280px 桌面及 1920px 超宽视口（校验通栏滚动体、对称留白与 `1720px` 内容上限）。Chromium 模拟不等同于原生设备验收。
标准版设置页（[`Settings.tsx`](../../src/features/settings/Settings.tsx)、[`SettingsSection.tsx`](../../src/features/settings/SettingsSection.tsx)、[`settingsSearch.ts`](../../src/features/settings/settingsSearch.ts) 与共享本地输入框 [`LocalSearchInput.tsx`](../../src/shared/ui/LocalSearchInput.tsx)）顶部提供多语言即时搜索（桌面支持 `/` 与 `Ctrl/Cmd+F` 直接聚焦搜索框；按本地化分组名、设置项标签与状态摘要匹配，自动展开命中分组并在无匹配时展示清空入口），并划分独立的「语言」（`#settings-language`）、「视频源」（`#settings-sources`）与「网络与安全」（`#settings-network`）分组；从无源引导页打开设置时始终保留返回键。宽容器（全平台容器满足 `clientWidth >= 760 && clientHeight > 520`，配合 `@container (min-width: 760px)`，无 `!isMobile` 单端门控，非搜索态）切换为主从分栏布局（`.ios-settings-layout.is-master-detail`）：左侧吸顶分组栏（`clamp(224px, 20cqi, 260px)`，使用 `aria-current="location"` 标示当前组），右侧单页展示激活分组面板（非激活分组保持挂载加 `hidden` 以保留草稿与异步状态），并在「视频源」与「局域网互联」面板内直接内嵌 `<SourceManager embedded />` 与 `<LanInterconnect embedded />` 消除二次弹窗嵌套（平板与展开横屏折叠屏同享主从双栏，见 [viewport-layout.md](viewport-layout.md)）、在「语言」面板宽容器（`>= 620px`）下启用双列卡片网格；搜索态及窄于 `760px` 的单栏视口保持可折叠手风琴（`aria-expanded`）与自适应 `<Sheet variant="dialog">` 交互。依不变量 14，桌面端窗口形态不具备手机 OLED 屏幕烧屏防护需求，[`Settings.tsx`](../../src/features/settings/Settings.tsx) 与 [`settingsSearch.ts`](../../src/features/settings/settingsSearch.ts) 仅在移动端（`isMobile`，覆盖 Android/iOS/HarmonyOS）展示与检索「OLED 防烧屏」，[`OledBurnInGuard.tsx`](../../src/shared/ui/OledBurnInGuard.tsx) 同步仅在移动端及 TV 版启用像素偏移保护（桌面端即便存在旧存储标记也不触发）。桌面侧栏（[`DesktopChrome.tsx`](../../src/app/shell/DesktopChrome.tsx) 与 [`desktop-chrome.css`](../../src/app/shell/desktop-chrome.css)）将「我的」入口统一收敛在底部账号卡（`data-tab="profile"`，不再与上方主导航重复），为折叠态导航项、顶栏工具及「快捷键」（`?`，派发 `hg:open-shortcuts`）补齐 `title` 提示，移除「首页」项上的右键切源入口（保留顶栏 `ActiveSourcePill` 与 `Ctrl/Cmd+Shift+S`），并对齐左下角版本标签内边距防止裁切；视频源管理卡片（[`SourceManager.tsx`](../../src/features/settings/SourceManager.tsx) 与 [`source-manager.css`](../../src/features/settings/source-manager.css)）保留主操作（启用/停用）、「测试」与「更多操作」（`···`）浮层菜单，移除单条源与已下载社区语言包前统一弹出共享 `ConfirmDialog` 确认。

### 跨平台错误边界、运行期诊断与 TV 壳契约

1. **标准版与 TV 错误边界及启动诊断**：
   - 标准版入口（[`src/main.tsx`](../../src/main.tsx)、[`src/app/AcceptedApp.tsx`](../../src/app/AcceptedApp.tsx)、[`src/app/App.tsx`](../../src/app/App.tsx)、[`src/features/feed/Home.tsx`](../../src/features/feed/Home.tsx)）与 TV 版入口（[`src/tv/bootstrap.tsx`](../../src/tv/bootstrap.tsx)、[`src/tv/TvApp.tsx`](../../src/tv/TvApp.tsx)、[`src/tv/PlayerPage.tsx`](../../src/tv/PlayerPage.tsx)）分别由 [`ErrorBoundary`](../../src/shared/ui/ErrorBoundary.tsx) 与 [`TvErrorBoundary`](../../src/tv/TvErrorBoundary.tsx) 包裹根视图、页面栈、详情与播放层；捕获渲染异常后呈现原地「重试」「返回」「返回首页」「重新加载」，TV 弹窗态错误边界接入 `useRemoteScope` 让遥控器返回键直接重置并退回上层，同时通过 `reportRuntimeError()` 将脱敏组件栈与摘要写入 `debug.log` 与播放诊断。
   - [`src/shared/diagnostics/runtimeDiagnostics.ts`](../../src/shared/diagnostics/runtimeDiagnostics.ts) 提供幂等的 `installGlobalErrorListeners()`（拦截 `error` 与 `unhandledrejection` 并脱敏 URL、Cookie、Authorization 与常见密钥键值）和 `scheduleBootDiagnostics()`；标准版 `main.tsx` 与 TV 版 `tv/bootstrap.tsx`（`{ layout: false }`）在首个成功提交后共用该链路。
   - Rust 侧 [`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) 在 `run()` 启动最早期注册 `logging::install_panic_hook(net::redact_error_proxy_auth)`，在 `setup` 中 `logging::bind(&dir)` 绑定数据目录，把经 URL 与密钥脱敏、按 UTF-8 边界截断（≤512 字节）的 `[panic]` 记录写入 `debug.log`（具备线程局部写锁与钩子重入守卫防死锁），并保留默认 panic 输出。
2. **长列表滚动快捷按钮与 TV 扫码配对浮层**：
   - [`ScrollEdgeButtons`](../../src/shared/ui/ScrollEdgeButtons.tsx) 通过 `safeMatches()` 安全包裹 `:focus-visible` 与 `:hover` 查询，避免不支持 `:focus-visible` 的老 WebView 抛 `SyntaxError`；除既有的频道、专题/标签详情、图文列表与详情、搜索、作者、创作者主页、「我的」与详情面板外，补齐分类（`Category`）、专题列表（`TopicsPage`）、全部标签（`TagsPage`）、排行榜（`RankPage`）、我的关注（`FollowingContent`）及设置页（`Settings`）6 个长滚动视图，并在搜索/弹窗展开时由 `active` 门控隐藏。
   - [`TvQrSyncModal`](../../src/features/settings/TvQrSyncModal.tsx) 的全屏扫码 Portal 接入 `useDialogFocusTrap`（焦点陷阱、背景兄弟节点 `inert`、关闭还原触发焦点）与 `registerOverlayBack`，`triggerTapFocus` 忽略按钮/输入框/链接等交互子控件点击以免误触发对焦光环，并在配对或同步进行中（`isBusy`）禁止关闭按钮、遮罩或返回键中断流程。
3. **TV 端壳层、6 分组设置、遥控焦点引擎与模态契约**：
   - `src/tv/` 全量接入 `tr()`/`N_()` 词条并纳入 `scripts/check-i18n.mjs` 统一校验；[`src/tv/SettingsPage.tsx`](../../src/tv/SettingsPage.tsx) 与 [`src/tv/SettingsSourcesPanel.tsx`](../../src/tv/SettingsSourcesPanel.tsx) 将设置收敛为 6 个语种无关的规范分组 ID（`settings-playback`「播放与画面」、`settings-sources`「视频源与线路」、`settings-sync`「局域网互联」、`settings-general`「通用与安全」、`settings-network`「网络与存储」、`settings-about`「关于」，兼容旧 `requestedGroup` 映射如 `sync`/`手机同步`/`lan`/`连接 TV` 并主动聚焦目标分组）。其中「局域网互联」由 [`src/tv/TvLanInterconnect.tsx`](../../src/tv/TvLanInterconnect.tsx) 提供 16:9 双栏遥控器界面（同步挂载于无源引导页 `compact` 模式），[`src/tv/TvProvider.tsx`](../../src/tv/TvProvider.tsx) 启动不再无条件监听局域网端口，仅当开启「允许已配对设备随时连接」（`allowBackground`）时静默启动已配对监听，并全局承接 `hg:lan-handoff` 跨屏接力（发送入口见 [`src/tv/TvHandoffModal.tsx`](../../src/tv/TvHandoffModal.tsx)）；「播放与画面」整合倍速（`0.5×`–`3×`）、画质（「标准」/「高清 HEVC」）、作品内自动续集、片头/片尾跳过预设与微调、画面增强、OLED 防烧屏与过扫边距；「视频源与线路」采用两行式源卡（含卡内状态、手动检查更新成功同步派发 `hg:line-changed` 与 `hg:source-changed`、单条/批量移除确认弹窗、`useRemoteScope` 返回退出批量态）；「通用与安全」提供内置简体中文/繁體中文/English 离线秒切与社区包下载、启动 PIN（含清除应用数据重置提示）与屏蔽标签 3 列网格及清空确认；「网络与存储」新增「严格安全模式」开关（[`src/tv/TvProvider.tsx`](../../src/tv/TvProvider.tsx) 启动同步 `app_boot.strict_security` 与 [`src/shared/lib/securityMode.ts`](../../src/shared/lib/securityMode.ts) 并暴露 `strictSecurity`/`setStrictSecurity`）、代理模式、缓存与播放日志（开关、上限档位 `LOG_LIMIT_TIERS`、清理释放字节与路径）。全部操作反馈经视口固定 `.tv-settings-toast` 展示（信息 5 秒自动清除，错误以 `role="alert"` 持久展示）。
   - [`src/tv/TvApp.tsx`](../../src/tv/TvApp.tsx) 在内容页顶部右上角渲染 `.tv-top-source-bar` 切源胶囊（`data-tv-focus="nav-source"`）并在所有非播放页响应全局 `menu` 键唤起 [`TvSourceSwitcher`](../../src/tv/TvSourceSwitcher.tsx)；主侧栏（`.tv-sidebar` 与 `.tv-sidebar-scrim`）仅在一级页签（`!current`）挂载，进入详情页（`.tv-detail-route`，全宽过扫安全边距）与播放页时隐藏主侧栏防止误触清空路由栈；焦点在主侧栏内按返回键或确认当前已激活页签时通过 `focusContent(page)` 优先收起侧栏并还原页面内容焦点（无可见内容控件时仍走默认返回防死锁）；无源引导页（`needsSource`）在存在已安装源时额外展示「启用已安装视频源」并禁用无效内容导航项；[`src/tv/HomePage.tsx`](../../src/tv/HomePage.tsx) 内置片架固定 `home-继续观看`、`home-推荐`、`home-热门`（切至英文/繁体仍保持区域标识不变），外部源频道固定使用 `ch-${idx}-${ch.id}` 避免撞名。
   - [`src/tv/remote.ts`](../../src/tv/remote.ts) 透传 `{ repeat?: boolean }` 元信息并映射电视遥控器频道键 `ChannelUp`（`166`）→ `"next"`、`ChannelDown`（`167`）→ `"previous"`；非 `<nav>` 内容区向左长按（`repeat: true`）或 260ms 内快连触达行首时阻断跨入 `<nav>`（松手停顿后单按「左」仍正常进入侧栏）；在 `MutationObserver` 中先做 O(1) 当前聚焦元素有效短路；焦点丢失修复仅在原区域非空时复用序号，否则优先落回非 `<nav>` 内容控件；`rememberFocus()` 忽略 `<nav>` 与 `[data-tv-modal]` 并按页记录最近非导航焦点；无 `data-tv-columns` 的折行 flex 容器支持按视觉行上下移动；`focusElement()` 为 Chrome 60–68 补齐 `scroll-margin` 几何回退并带入被裁切的分区/页面标题。[`TvModal`](../../src/tv/ui.tsx) 提供固定顶栏 `.tv-modal-head`、独立滚动 `.tv-modal-body`（溢出渐隐）与可选 `.tv-modal-foot`，挂载时对所有祖先兄弟节点设置 `inert` 与 `aria-hidden="true"`，卸载时完整还原并优先同步归还触发焦点（保留 `rAF` 兜底）。
   - [`TvApp`](../../src/tv/TvApp.tsx) 捕获 `removeDemoOffline` 失败并写入全局 `.tv-notice`（切源时自动清除）；[`TvSourceSwitcher`](../../src/tv/TvSourceSwitcher.tsx) 区分源加载失败（展示错误与「重试」，不误显空态）与真实空列表；[`LibraryPage`](../../src/tv/LibraryPage.tsx) 清空观看记录弹窗默认聚焦「取消」并在异步清理（`busy`）期间锁死按钮与返回键；[`BrowsePage`](../../src/tv/BrowsePage.tsx) 隐藏标签全被屏蔽的空分组。
   - TV 端焦点环契约（[`src/tv/tv.css`](../../src/tv/tv.css)、[`src/tv/player/player.css`](../../src/tv/player/player.css)、[`src/styles/quick-language-bar.css`](../../src/styles/quick-language-bar.css)）：为兼容 Android TV 常见老版本 WebView（Chrome 60～93 下 `outline` 不跟随 `border-radius` 会露出直角外框）并保持海报卡同心圆角，TV 各类焦点控件（圆角按钮、胶囊/圆形按钮、列表卡、协议操作、快捷语言浮岛、播放器进度条与控制栏）统一保留 `outline: 2px solid transparent; outline-offset: 0`（兼顾高对比度模式与测试断言）并以严格贴合 `border-radius` 的 `box-shadow` 绘制选中光晕/外框，海报卡 `.tv-card:focus` 的高亮框紧贴 `.tv-card-art` 海报圆角；横图封面衬底 `.tv-cover-backdrop` 采用零模糊低透明底图加 `::after` 暗角渐变，不在滚动列表启用实时 `filter: blur(12px)`。
   - TV 端冷启动、片架、切集与搜索性能契约：[`src/tv/TvProvider.tsx`](../../src/tv/TvProvider.tsx) 冷启动复用同一次挂载 `api.sourceState()` 并与 `api.boot()`、（无旧账号存储键 `hghubx_accounts_v1` 时的）`initializeLibrary()` 并发执行，就绪前忽略 `subscribeLibrary` 预热重载，按解析出的激活源 ID 执行单次 `setLibrarySource()` + `listLibrary()` 且在源 ID 未变时跳过重复扫描；[`src/tv/HomePage.tsx`](../../src/tv/HomePage.tsx) 并发请求「推荐」「热门」与频道货架（保持货架顺序与「推荐」错误口径）；[`src/tv/PlayerPage.tsx`](../../src/tv/PlayerPage.tsx) 前台非直链态提前调 `preloadHls()`，向 `VideoSurface` 透传 `initialStartTime`/`initialStartKey` 避免续播/跳片头先拉第 0 分片（已按目标预启时跳过重复 seek），将 5 秒进度保存定时器严格门控在 `playing && foreground` 并对未变进度去重（避免暂停/播完模态下持续写 IndexedDB 与触发 30 秒局域网快照），同源/同偏好/同重试与传输代次切集复用已校验视频详情并优先消费 `prefetched` 缓存（下一集 `api.play` 预取延后至 3.5 秒避开快切浪涌），且经 `createPlaybackClock()` 与 `TvPlayerProgress`（仅控制栏可见且非预览拖动时订阅 `useSyncExternalStore`）隔离 4–10 Hz 进度时钟；[`src/tv/SearchPage.tsx`](../../src/tv/SearchPage.tsx)、[`src/tv/search/catalog.ts`](../../src/tv/search/catalog.ts) 与 [`src/tv/TvApp.tsx`](../../src/tv/TvApp.tsx) 保留本地拼音首字母目录检索契约，同时仅在搜索页活跃时推进目录抓取、暂停或隐藏时立即 `clearTimeout`、索引完成且 24 小时内新鲜时停止 60 秒轮询，并对同步期结果刷新做 4 秒节流（无词且已满首屏 20 条时待索引完成再刷新），接入 [`useGridWindow`](../../src/tv/useGridWindow.ts)（3 列 36 卡窗口、切词重置 `revealTick` 并防挂载误跳底）及记忆化键盘、结果网格与结果卡；[`src/tv/lan/LanSpace.tsx`](../../src/tv/lan/LanSpace.tsx) 移除无依赖 `useLayoutEffect` 强制回流并在 [`src/tv/tv.css`](../../src/tv/tv.css) 配合 `is-paused`/`[hidden]` 于隐藏态暂停空态轨道呼吸动画。
4. **跨平台官方语言包与方案 A 底部快捷切换（不变量 14 全端对等）**：
   - Rust 侧 [`src-tauri/src/i18n_packs/`](../../src-tauri/src/i18n_packs/mod.rs) 采用纯跨平台实现（复用标准库、`crate::net`、`ring` 与 `app_data_dir()`，不含平台 `cfg` 割裂），在 Windows、macOS、Linux、Android、iOS 与 HarmonyOS（`target_env = "ohos"`）上具备一致的下载、验签与原子持久化能力。
   - 前端方案 A 底部浮岛胶囊（[`QuickLanguageBar.tsx`](../../src/shared/ui/QuickLanguageBar.tsx)）保持桌面端、移动端（Android/iOS/HarmonyOS）与 Android TV 三端体验对等，且不暴露任何第三方导入入口：
     - **使用协议页**：浮岛挂在 `.hg-agreement-card` 外独立安全区以避免被卡片 `overflow: hidden` 裁切向上弹层，同时将 [`UsageAgreement.tsx`](../../src/shared/ui/UsageAgreement.tsx) 的焦点陷阱根容器 `panelRef` 上移至 `.hg-agreement`，确保键盘 `Tab` 可完整覆盖协议操作与语言列表；打开/切换语言绝不误触协议同意，按下 `Escape` 或 Android/HarmonyOS 系统返回键优先收起语言弹层。
     - **标准版无源引导页与桌面端主壳**：[`AcceptedApp.tsx`](../../src/app/AcceptedApp.tsx) 在全端首次无源引导（`SourceOnboarding`）底部展示浮岛；进入有源主壳后，仅桌面端 [`App.tsx`](../../src/app/App.tsx) 保留底部浮岛直至用户收起（写入 `hghubx_locale_bar_dismissed_v1`，处于首页根播放页 `tab === "home" && stack.length === 0`、进入「设置」页、全屏/清屏/锁屏播放、详情播放或打开模态弹层时自动隐藏），移动端（Android/iOS/HarmonyOS）主壳不叠加该浮岛以避免遮挡 `TabBar` 与播放 HUD，用户可在「设置 → 语言」随时切换。应用更新浮窗 [`AppUpdatePrompt`](../../src/features/settings/AppUpdatePrompt.tsx) 在桌面端停靠右上角、移动端锚定于底栏上方安全区，更新详情 [`UpdateDialog`](../../src/features/settings/UpdateDialog.tsx) 在移动端以底部 `Sheet` 展示。
     - **Android TV 端**：底部胶囊收敛于首启使用协议页与无源引导页（`needsSource` `SourceGate`），已启用视频源进入内容页后不再浮盖首页/浏览/搜索/片库（常规语言切换在「设置 → 通用与安全」完成）；展开语言列表时通过 `data-tv-modal="locale-picker"`、`aria-modal="true"` 与 `useRemoteScope` 建立独立遥控器焦点作用域，方向键在列表内移动，按返回键优先收起弹层并将焦点归还胶囊而非退出外层页面。

## 状态转换

- iOS 页面加载：`Started` → 应用布局；`Finished` → 再应用布局并关闭文本交互 → 80ms/350ms
  补应用。输入框 focus/blur → `set_text_interaction` 开关。
- 移动全屏方向与沉浸：`setMobileOrientation` / `setMobileImmersive` 统一先派发 `set_orientation` /
  `set_immersive` IPC（iOS 经 `ios_layout`、HarmonyOS 经 `ohos_window` → `WindowBridgePlugin`），
  再兼容 Android `__HG_ANDROID__` 桥接；`setMobileImmersive` 按当前目标值与桥接实例去重（页面回到前台时重置去重状态），`useFsOrientation` 仅在实际进入沉浸态后于失活或卸载时恢复 `false`，避免进入全屏时的 `true → false → true` 系统栏闪烁与切页冗余桥接；HarmonyOS 退出横屏先切 `PORTRAIT` 并以单调令牌在 450ms 后
  恢复 `AUTO_ROTATION_RESTRICTED`。
- iOS 媒体：首次播放 → `origin()` 启动 listener；已有且任务未结束 → 复用；listener 结束 →
  下一次 `origin()` 替换成新端口。服务端不跨进程持久化 capability。
- iOS 音频会话：活跃播放 → `sync_native_media_session` 按 `(playing, backgroundPlay, muted)` 去重激活独占 `AVAudioSessionCategoryPlayback` + `AVAudioSessionModeDefault`（静音态仅停用并被动停靠 `Ambient`，绝不对 `Ambient` 调 `setActive:YES`）；来电/音频中断开始（600ms 静音→有声切换窗外）→ 按单调代次复位 `gDesiredAudioMode`/`gAppliedAudioMode` 并派发 `pause`（中断结束带 `ShouldResume` 重激活并派发 `play`，无 `ShouldResume` 或手动续播亦正确重新激活）；耳机拔出 → 派发 `pause`；开启「后台播放」切后台 → 重申会话并派发受播放意图守卫的单次 `bg_resume`；关闭「后台播放」切后台、持续暂停宽限到期、停止、卸载或退出 → 释放焦点并被动停靠 `Ambient`。
- Linux 媒体：进程启动 → 绑定 17650；绑定失败只写 stderr，播放失败；WebView 就绪 →
  `NoProxy`；媒体请求 → `media::handle` → 响应。
- 窗口：macOS 在 `setup` 创建；Windows/Linux 使用配置窗口 + 前端拖拽；移动端由 Tauri
  mobile entry point 创建。
- 代理：系统代理指纹变化 → `refresh_media_scope()` 推进代次；下一次媒体请求重新建客户端。

## 约束与失败行为

- `media::LOCAL_ORIGIN`、`src/shared/api/api.ts` 的 `LOCAL`、Linux `PORT`、iOS loopback 端口必须成对
  修改；任何一处不一致都会表现为封面/清单加载失败，而不是编译错误。
- 自定义协议/CSP 只能在平台配置中按需扩到本地媒体地址；不得加入任意 `http:`/`https:` 或
  放宽 `script-src`、`connect-src`、`frame-src`。iOS 配置只额外允许 `http://127.0.0.1:*` 作为
  `media-src`。
- 平台监听器只绑定回环地址，必须有连接/头/时间上限；不能把监听端口或 capability 当作
  用户认证，真正的登录仍是 `SessionStore`。
- Linux 端口绑定失败不能静默退回到 `hg://` 假装成功；GStreamer 播不了，必须在 UI 暴露播放
  错误。macOS 红绿灯测量失败必须回退配置值，不阻塞窗口创建。
- `if-range` 或重复 `Range` 一律退回完整响应，不能把不完整分片当成 206 返回。
- 平台专属代码用 `cfg` 隔离；不要在非目标平台编译 UIKit/AppKit/WebKitGTK 类型。

## 验证命令

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib
pnpm build
pnpm test:error-boundary
pnpm test:ui-resilience
pnpm test:tv-fixes
node scripts/test-tv-remote.mjs
node scripts/test-duo-layout.mjs
node scripts/test-ios-native-media.mjs
node scripts/test-mobile-orientation.mjs
```

单元测试覆盖 macOS 红绿灯居中、Apple 代理匹配、Linux 响应头/HEAD、iOS 请求校验和媒体
Range。浏览器脚本只能验证前端传输契约与布局，不替代 iOS WKWebView、Android WebView、
Linux GStreamer 或 Windows WebView2 的实机矩阵；真机结果应单独记录为“已验证/待核实”。
Android 登录键盘需安装标准版 APK，用原生软键盘复测 `320 × 568 dp` 和 `360 × 840 dp`：
进入「我的 → 登录」，保持键盘展开，上划到密码框与「登录」按钮，确认按钮仍可操作；收起键盘后
弹层恢复普通高度。浏览器几何测试不替代此验收。
