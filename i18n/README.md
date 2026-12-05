# HGhubX 语言包贡献指南

> English guide: [README.en.md](README.en.md)

HGhubX 客户端内置简体中文（`zh-CN`）、繁體中文（`zh-TW`）与 English（`en`）；其中 `zh-TW` 与 `en` 直接以 [`i18n/packs/`](packs/) 下的 JSON 为单一事实来源随包构建，其余社区界面语言均作为独立纯 JSON 语言包存放在 [`i18n/packs/`](packs/) 目录，经维护者审查合并 PR 后由官方自动发布，用户在客户端内即可一键下载并校验切换。

**本仓库不提供第三方本地或外链导入功能**：所有可供下载的语言包都必须通过本仓库 PR 审阅合入，以确保术语准确与使用协议完整。

---

## 贡献规则（自动 CI 强门禁）

1. **只改语言包文件**：翻译 PR 只允许新增或修改 `i18n/packs/<locale>.json`，禁止夹带 `src/`、`src-tauri/`、`.github/`、`scripts/`、文档或任何其他文件。
2. **一语言一文件**：文件名须与 `locale` 字段完全一致，采用标准 BCP-47 标签（如 `th.json`、`ja.json`、`ko.json`、`fr.json`），禁止提交源语言 `zh-CN.json`。
3. **固定 9 字段 Schema（`hghubx-i18n-pack/v1`）**：只填写下述 9 个顶层字段，不手写 `sha256`、`tier`、`coverage` 或下载地址（发布时由官方 CI 自动计算）：

```json
{
  "schemaVersion": "hghubx-i18n-pack/v1",
  "locale": "th",
  "name": "Thai",
  "nativeName": "ไทย",
  "htmlLang": "th",
  "dir": "ltr",
  "packVersion": "1.0.0",
  "author": "@your-github-handle",
  "messages": {
    "首页": "หน้าแรก",
    "设置": "การตั้งค่า",
    "协议版本 {0}": "เวอร์ชันข้อตกลง {0}"
  }
}
```

4. **内容安全与护栏**：
   - 单文件 ≤ `512 KB`，无 BOM UTF-8，禁止重复 JSON 键；
   - 占位符（`{0}`、`{1}`）须与中文源键严格一致；
   - 禁止在译文中新增源键不存在的 URL、域名、脚本标签或控制／BiDi 混淆字符；
   - 含 `HGhubX` 与 `PolyForm Noncommercial 1.0.0` 的品牌及许可条款须保留原文标识；
   - 新语言包覆盖率须 ≥ `30%`，允许未翻译条目直接省略（运行期自动回退简体中文），且禁止编造源码中不存在的键；
   - `name` 须为以英文字母开头的英文语言名（如 `Chinese (Traditional)`、`Japanese`、`Thai`），用于客户端跨语言识别与 A–Z 排序；
   - `dir` 当前仅开放 `"ltr"`。

---

## 方式一：本地 CLI（推荐，只需 Node 22 + pnpm，无需安装 Rust）

```sh
pnpm install --frozen-lockfile

# 1. 初始化新语言（自动在 .i18n-todo/<locale>.missing.json 生成带英文参考与源码位置的工作表）
pnpm i18n:init th --name "Thai" --native "ไทย" --author "@your-handle"

# 2. 更新已有语言（仅导出新增缺失词条）
pnpm i18n:sync th

# 3. 填完 .i18n-todo/th.missing.json 中的 translation 字段后合并回语言包
pnpm i18n:apply th --bump patch

# 4. 本地快速校验（与 CI 100% 同源，耗时 < 1 秒）
pnpm i18n:check th

# 5. 可选：在浏览器实时预览桌面／手机／TV 排版（免编译 Rust）
pnpm i18n:preview th
```

> `.i18n-todo/` 已加入 `.gitignore`，提交 PR 时只需提交 `i18n/packs/<locale>.json`。

---

## 方式二：零本地环境（GitHub 网页直接提交）

- **增量修词／补翻**：直接在 GitHub 网页编辑 `i18n/packs/<locale>.json` 发起 PR 即可（键序与缩进仅作非阻断提示，不会因格式卡住提交）。
- **新增整套语言**：从官方 `i18n-packs` Release 下载最新 `template.json` 作为参考，整理为扁平 9 字段 JSON 后直接在网页新建 `i18n/packs/<locale>.json` 提交 PR。
