# 视频源插件

## 责任与事实来源

[插件开发指南](../source-plugins/README.md)是面向作者的接口入口。本页说明客户端内部边界。
插件负责上游请求、解析和 ID；客户端负责导入、信任判断、调用、媒体路由和本地片库。

| 边界 | 代码 |
| --- | --- |
| 包格式、版本、验证、分享口令 | [manifest.rs](../../src-tauri/src/source/manifest.rs)、[verify.rs](../../src-tauri/src/source/verify.rs) |
| 导入、更新、回滚、检测、激活 | [commands.rs](../../src-tauri/src/source/commands.rs)、[store.rs](../../src-tauri/src/source/store.rs) |
| 方法调用、网络及持久宿主原语 | [runtime.rs](../../src-tauri/src/source/runtime.rs)、[业务 IPC](../../src-tauri/src/api/) |
| 前端接口与卡片类型 | [api.ts](../../src/shared/api/api.ts)、[types.ts](../../src/shared/api/types.ts) |
| 标准版与 TV 的源更新入口 | [sourceAutoUpdate.ts](../../src/shared/model/sourceAutoUpdate.ts)、[TvProvider.tsx](../../src/tv/TvProvider.tsx) |
| 多端首页快捷切源 | [useLongPress.ts](../../src/shared/ui/hooks/useLongPress.ts)、[SourceQuickSwitcher.tsx](../../src/features/settings/SourceQuickSwitcher.tsx)、[TvSourceSwitcher.tsx](../../src/tv/TvSourceSwitcher.tsx)、[remote.ts](../../src/tv/remote.ts) |
| 作者工具与无网络样例 | [pack-source.mjs](../../scripts/pack-source.mjs)、[demo-offline](../../examples/sources/demo-offline/) |

## 运行时路径和失败行为

1. 导入读取 JSON 或解码分享口令；远程导入先读取 HTTPS 内容。包校验与签名检查通过后，
   宿主调用可选的 `init`，然后安装。更新要求相同 ID、较高版本；初始化失败保留旧版。
2. 激活源后，业务 IPC 根据源能力转发 JSON 参数。每次方法调用新建 QuickJS 上下文；
   地址策略、超时、授权及 KV 由宿主处理。插件返回的 JSON 由调用端解释。
3. 视觉和播放只使用客户端媒体路由。源线路与普通媒体地址分离，详见
   [上游线路](upstream-lines.md)和[网络、代理与媒体](network-proxy-media.md)。
4. 插件 KV 随源 ID 持久化，不随线路切换或同 ID 更新丢弃；移除源会删除对应 KV。
   用户的本地片库独立，不能用卸载源或清空片库代替 ID 兼容迁移。
5. 成功空列表与方法失败必须分开。浏览器里看到「无结果」不代表请求成功，排查时应核实
   插件是否把 HTTP 错误吞成空数组。检测只核对所选列表方法和条目数组，不保证详情或播放可用。
6. 多端首页快捷切源：当运行环境支持视频源插件（`sourceStateStatus === "ready"` / TV `sourceState !== "unsupported"`）且当前导航包含「首页」按钮时，支持直接呼出轻量级「切换视频源」面板（一键切换并关闭，底部提供「管理视频源」直达完整管理页）：
   - 移动端（Android／iOS／HarmonyOS／iPhone Duo 含侧栏）：长按「首页」约 420 ms（滑动超过 10 px 或触发底栏横划即取消，触发后拦截松手点击避免误刷），弹出底部 `Sheet`，保留置顶／分组／备注顺序；
   - 桌面端（Windows／macOS／Linux）：支持长按或右键侧栏「首页」（及键盘聚焦按 `ContextMenu`／`Shift+F10`），弹出居中 `Modal`；
   - Android TV：遥控器聚焦侧栏「首页」时按住确认键（OK／Enter 约 500 ms，短按松手仍正常回首页）或按菜单键（`ContextMenu`／`F2`／Android `KEYCODE_MENU`），亦兼容飞鼠／鼠标长按与右键，弹出 `TvModal` 并可通过「管理视频源」直达「设置 → 视频源」。

## 验证

标准版 [CI](../../.github/workflows/ci.yml) 在前端校验里独立检查 v1 的 [SDK 类型声明](../../sdk/source-plugin/v1/index.d.ts)。
作者预检和离线示例的打包流程见[开发指南](../source-plugins/README.md#3-预检打包和导入)；
预检不执行第三方代码，运行时兼容性仍由客户端导入与相应功能验证。
