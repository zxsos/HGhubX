# UI 组件统一规范

所有用户可见的界面都先复用仓库已有组件。页面负责业务状态和内容组合，公共组件负责主题、尺寸、交互与无障碍语义。下表不是组件白名单；未列出的控件也须先在 `src/shared/ui/` 或对应子系统查找同类，再决定是否扩展，不在业务页面复制另一套。

## 按用途选组件

| 用途 | 首选实现与边界 |
| --- | --- |
| 操作按钮、图标按钮 | [`Button`](../../src/shared/ui/ios/controls.tsx)；用 `variant` 表示主操作、次操作、轻量操作或危险操作。图标复用 [`icons.tsx`](../../src/shared/ui/icons.tsx)，纯图标操作必须有可访问名称。 |
| 输入、表单与搜索 | [`Input`、`TextArea`、`Form`](../../src/shared/ui/ios/controls.tsx)；本地列表筛选复用 [`LocalSearchInput`](../../src/shared/ui/LocalSearchInput.tsx)，远程搜索沿用业务搜索入口。原生 `type=file` 可在组件内部保留给系统文件选择器。 |
| 选择、开关与筛选 | 单选字段用 [`SourceSelect`](../../src/shared/ui/SourceSelect.tsx)，桌面用锚定列表，手机默认用底部 `Sheet`。少量并列切换用 [`SegmentedControl`](../../src/shared/ui/ios/controls.tsx)，布尔设置用 [`Toggle`](../../src/shared/ui/ui.tsx)，视频排序复用 [`VideoSortMenu`](../../src/shared/ui/VideoSortMenu.tsx)。动作菜单与表单单选的语义不同；不新增原生 `<select>` 或自制单选弹层。 |
| 对话框、确认、抽屉与引导 | [`Modal`、`Sheet`、`GuideFrame`](../../src/shared/ui/ios/overlays.tsx) 承接焦点与返回栈；标题和确认复用 [`DialogHeader`、`ConfirmDialog`](../../src/shared/ui/ui.tsx)。打开时隔离底层，关闭时恢复有效焦点，`Escape` 与系统返回键优先关闭顶层，不穿透退页。 |
| 容器、卡片、封面与列表 | 普通面板用 [`Surface`](../../src/shared/ui/ios/controls.tsx)；内容卡片复用 [`MediaCard`、`RowCard`、`RankRow`](../../src/shared/ui/cards.tsx)，图片和头像复用 [`Img`、`Avatar`](../../src/shared/ui/ui.tsx)，横向列表与大网格分别复用 [`HorizontalShelf`](../../src/shared/ui/HorizontalShelf.tsx) 和 [`VirtualMediaGrid`](../../src/shared/ui/VirtualMediaGrid.tsx)。 |
| 加载、空态、错误、提示与进度 | [`Loader`](../../src/shared/ui/ios/effects.tsx) 或共享骨架屏负责加载；[`Empty`、`ToastHost`](../../src/shared/ui/ui.tsx) 负责空态和反馈；线路或站点恢复复用 [`ErrorRecoveryActions`](../../src/shared/ui/ErrorRecoveryActions.tsx)。播放器缓冲及传输进度沿用各自的 [`BufferingIndicator`](../../src/features/playback/BufferingIndicator.tsx) 和 [`SourceTransferProgressCard`](../../src/shared/ui/SourceTransferProgressCard.tsx)。 |
| 其他业务组合 | 标签、导航、媒体控制等优先复用现有同类组件，例如 [`ContentTags`](../../src/shared/ui/ContentTags.tsx) 与 [`TagBlockMenu`](../../src/shared/ui/TagBlockMenu.tsx)。跨功能复用的基础行为放入 `src/shared/ui/`，不反向依赖业务页面。 |

## 平台和评审规则

- 标准版共享语义组件和主题变量，主题与端形态差异在组件或样式层处理，不在页面硬编码颜色、复制组件外观。经典风格深色采用深邃冷曜石影院色调（纯实色页面舞台、冷灰阶表面与克制阴影），浅色采用清爽中性冷白工作室表面，沿用原有珊瑚红品牌强调色与 4 标签底栏架构；主操作按钮禁用态（非 `aria-busy`）走不透明低对比度实体样式确保深浅色文字可读，经典开关隐藏拇指内装饰符号（Android 选用 Material 3 时仍保留 MD3 勾选图标与状态层）；经典移动端悬浮底栏、顶部源切换胶囊、分类快捷胶囊与「我的」顶栏双联胶囊统一采用「通透冰晶」液态玻璃材质（非视频浏览页全平台启用低不透明度磨砂折射、斜向镜面光泽与双层顶底高光棱边，首页硬件视频流与拖拽态仍停用 `backdrop-filter` 改用高透烟熏玻璃底与双层棱边防视频回读发热）；非视频浏览页经典底栏支持双岛分离自动缩小（列表下滑或向下轻扫底栏时平滑收拢为左下当前页 52px 玻璃圆球与右下独立搜索玻璃圆球，上滑、回顶、点击圆球或键盘聚焦即刻弹回展开，Android MD3 与折叠屏 Duo 竖栏保持各自原生导航行为）。Android 经典默认与原生 Material 3 切换及 WebView 降级见[平台壳](platform-shells.md)。
- 海报卡片（[`MediaCard`](../../src/shared/ui/cards.tsx)）在经典风格下使用 14px 圆角（横版 12px）与 1px 内描边（`html:not(.theme-md3) .ios-poster-art::after`，不与 MD3 按压态层冲突），避免暗封面融入深黑背景；角标与评分收拢为 18px/19px 高度的 5px 圆角微标签（`原创`/`热播`/`新片` 在窄屏单行排布且留足 58px 右侧评分避让空间），底部渐变压暗收窄并在桌面端提供克制的悬停微抬与封面微缩放（遵循 `prefers-reduced-motion`）；「我的」页收藏与观看历史卡片经 [`watchProgressRatio`](../../src/shared/model/favoriteProgress.ts) 在封面底边展示 3px 观看进度条。
- 分类页（[`Category.tsx`](../../src/features/category/Category.tsx)）在首个视频/推荐频道就绪且不少于 3 条条目时展示 3D 层叠封面轮播主视觉（[`CategoryHeroCarousel.tsx`](../../src/features/category/CategoryHeroCarousel.tsx)，静态封面模糊氛围光、左右侧倾预览、底部居中标题与胶囊分页指示器，自适应竖版/横版/方图比例，遵循 `prefers-reduced-motion` 与 `prefers-reduced-transparency`）；经典风格下快捷入口（`.ios-category-links`）收敛为单行横向液态玻璃胶囊（桌面端居中排布，去重框图标盒与右侧箭头，MD3 仍保留原多列磁贴），频道标题采用纯排版大字加右侧轻量「全部」链接；「我的」页移动端顶栏「扫码 / 设置」收拢入配对液态玻璃双联胶囊（`.ios-profile-action-capsule`，保留 44px 触控热区与 MD3 独立样式）。
- 详情面板（[`VideoDetailsPanel`](../../src/features/feed/VideoDetailsPanel.tsx)）顶部使用静态封面模糊氛围层（`<img>` + CSS `filter: blur()` + 渐隐遮罩至 `--detail-surface-bg`，不叠加实时视频 `backdrop-filter`，在 `prefers-reduced-transparency`/`prefers-contrast: more`/`forced-colors` 下隐藏），配高辨识度封面、评分/总集数徽章条与扁平创作者卡；选集面板（[`EpisodesPanel`](../../src/features/feed/Panels.tsx)）基于 `episodeDisplayTitle` 自动在数字紧凑网格（4–6 列）与双列宽卡（`<300px` 单列，展示编号与两行标题）间切换，并读取 `useHistory()` 标注「正在播放」与「已观看」状态。
- 「我的」页「继续观看」（[`Profile.tsx`](../../src/features/account/Profile.tsx)）在单条未看完记录时展示紧凑单卡，多条未看完记录（至多 8 条）复用 [`HorizontalShelf`](../../src/shared/ui/HorizontalShelf.tsx) 渲染横向续播轨（按作品原始封面比例保留左图右文与 3px `--p-accent` 进度条，避免人像/标题裁切）。
- 桌面端侧栏（[`DesktopChrome.tsx`](../../src/app/shell/DesktopChrome.tsx)、[`desktop-chrome.css`](../../src/app/shell/desktop-chrome.css)）统一源选择、搜索入口与导航项为 12px 圆角与预留 1px 透明边框防选中抖动，主内容舞台（`.win-main`）加 1px `--ios-edge` 细描边分隔深黑底板（全屏与竖屏停靠态清零）；桌面播放器进度条（`.desktop-seek`）、弹出菜单与底幕对齐影院深黑底色与 `--p-accent` 进度色，移动端播控停靠条统一 14px 圆角与冷曜石半透底色（零实时视频 `backdrop-filter`）。
- [快捷切源](../../src/features/settings/SourceQuickSwitcher.tsx)为每个源提供 32px 圆角矩形首字徽标（`.source-switch-badge`，当前激活源走品牌强调色底，其余源按源 ID 哈希分配低饱和语义色），当前源行仍使用配对的 `bg-pc` / `text-on-pc`，名称、版本号和「使用中」标记均按选中容器配色，不依赖主色的透明度混合。
- 经典风格下设置页分组与桌面侧栏图标（`html:not(.theme-md3) .ios-setting-icon` 与 `.ios-settings-rail-item`）使用按 `data-settings-group` 区分的 8 组低饱和语义色圆角矩形徽标（32px / 26px，深浅双色均满足对比度要求，MD3 仍保留自身色调圆形图标）。设置页（[`Settings.tsx`](../../src/features/settings/Settings.tsx)、[`SettingsSection.tsx`](../../src/features/settings/SettingsSection.tsx)）按「基础体验 / 源与连接 / 数据与诊断 / 应用」4 个语义簇组织：经典移动端同簇共享一张内嵌圆角分组卡片（`.ios-settings-cluster-card`）并采用 54px 单行右对齐摘要值，MD3 继续保留各自独立 M3E 卡片与簇标题；移动端单入口分组（「局域网互联」及无线路能力时的「视频源」）非搜索态支持单击直达管理面板，避免先展开再点的二次套壳；桌面侧栏按簇展示微标题与细分隔线，「播放」与「存储与诊断」长面板内按二级子标题（`.ios-settings-subhead`）分块，搜索设置时自动高亮并滚动定位首个命中行。
- 移动端窄屏多选项与操作按钮组优先使用等宽网格而非零散换行：设置与弹幕密度等 4–6 项单选复用 `.ios-option-grid`（`data-count` 12 列平衡排布，避免长文案截断和单颗孤儿按钮）；分类页快捷入口（`CollectionLinks`）在经典模式走单行液态玻璃胶囊，在 MD3 模式按 `data-count` 对齐横向卡片节奏（5 项采用上 2 下 3 的 6 列平衡排布，不混排竖向半宽磁贴）；[`ErrorRecoveryActions`](../../src/shared/ui/ErrorRecoveryActions.tsx) 在非紧凑 `variant="overlay"` 卡片内自动铺开为对称双列网格（3 项时较宽的站点验证按钮占满整行），并与全宽主按钮对齐。设置分组内的二级子标题（`.ios-settings-subhead`）统一复用 `.ios-setting-icon` 与 36px 图标列对齐，移动端设置页滚动底部预留 `ScrollEdgeButtons` 避让空间。
- 桌面与移动端播放器控制条按语义分组并保持高度一致：桌面右侧依次为「流与弹幕 → 分隔线 → 音量与工具 → 分隔线 → 视口与全屏」；移动端全屏底栏右侧按「文字参数胶囊 → 圆形图标按钮」收拢并统一 38px 可见高度（触控热区保留 44px）。
- TV 是独立版，复用 [`TvModal`、`TvStatus`、`TvCard`、`TvCoverImg`](../../src/tv/ui.tsx) 和[遥控器焦点管理](../../src/tv/remote.ts)；不把触屏 `Sheet` 或普通网页下拉直接搬到 TV。
- 系统文件选择、窗口壳、首启协议与专用媒体手势控件可保留必要的原生语义和平台桥接。新增或修改例外时，须在对应子系统说明原因并验证相关交互。组件内部使用原生标签承载语义，不等于业务页面可以自行复制组件；既有专用菜单不按外观批量替换。
- 评审检查已选、禁用、加载、空态与错误；桌面检查键鼠，手机检查触控和窄屏，TV 检查遥控器。主题切换不丢对比度，可见文案和无障碍名称统一用语义 i18n。来源、权限、发送条件等业务规则仍由调用方负责。
- 查找旧表单选择控件可用 `rg -n '<(select|datalist)\b' src src-tauri`；审查自定义菜单、按钮或弹层还须核对其用途和焦点行为，不能只按标签判定。
