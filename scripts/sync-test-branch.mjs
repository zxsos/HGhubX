#!/usr/bin/env node
/**
 * 维护 `test` 自动集成预览分支（由 `.github/workflows/sync-test-branch.yml` 与 `.github/workflows/test-preview.yml` 调用）：
 * 1. 基于单一 `test` PR 标签驱动信任继承（`--mode gate`）：
 *    - 仅面向 `base=main`、非草稿且包含客户端构建相关改动的 PR 自动继承 `test` 标签；
 *    - 仓库所有者默认可信，移除单条 PR 的 `test` 标签仅移出该 PR，不连坐清空历史 PR；
 *    - 对外部作者在任意 PR 移除 `test` 标签时，先全量分页收集再清理该作者名下其它历史 PR 的 `test` 标签；
 *    - 手动移除 `test` 标签的 PR 在后续 `synchronize` 推送新提交时不会自动重新贴标。
 * 2. 每次同步时从最新 `origin/main` 重建 `test`（`--mode sync`）：
 *    - 外部 PR 若涉及 `.github/`、`src-tauri/build.rs`、`vite.config.ts` 或非测试构建脚本，按安全策略拒绝自动合入；
 *    - 仅在文档、`*.md`、`sdk/`、`scripts/test-*.mjs`、`.github/workflows/` 或 `package.json` 的无冲突字段/`test:*` 脚本发生合并冲突时，在 `test` 预览分支自动解决并保留业务代码；
 *    - 存在真实代码冲突的 PR 自动跳过并在日志与预览说明中列出具体冲突文件；树未变时同步原地刷新 `test-pre` 合并/跳过清单。
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEST_LABEL = "test";
const PR_SECTION_MARKER = "## 本次已合入的测试 PR";
const dryRun = process.argv.includes("--dry-run");
const modeIdx = process.argv.indexOf("--mode");
const mode = modeIdx >= 0 ? (process.argv[modeIdx + 1] || "all").trim() : "all";
if (!["all", "gate", "sync"].includes(mode)) {
  throw new Error(`[test-preview] 不支持的 --mode 值：${mode}（仅支持 all / gate / sync）`);
}

const token = process.env.GITHUB_TOKEN || "";
const apiBase = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
const repoSlug = process.env.GITHUB_REPOSITORY || "zxsos/HGhubX";
const [owner, repo] = repoSlug.split("/");
const repoOwner = process.env.GITHUB_REPOSITORY_OWNER || owner;
const eventName = process.env.GITHUB_EVENT_NAME || "workflow_dispatch";
const eventPath = process.env.GITHUB_EVENT_PATH || "";
const outputPath = process.env.GITHUB_OUTPUT || "";
const summaryPath = process.env.GITHUB_STEP_SUMMARY || "";
const notesOutPath = process.env.TEST_NOTES_PATH || "test-release-notes.md";

if (!token && !dryRun) {
  throw new Error("[test-preview] 缺少 GITHUB_TOKEN");
}

function setOutput(key, value) {
  console.log(`[output] ${key}=${value}`);
  if (outputPath) {
    appendFileSync(outputPath, `${key}=${value}\n`);
  }
}

function appendSummary(markdown) {
  if (summaryPath) {
    appendFileSync(summaryPath, `${markdown}\n`);
  }
}

function git(args, { allowFail = false } = {}) {
  const res = spawnSync("git", args, { encoding: "utf8" });
  if (res.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${(res.stderr || res.stdout || "").trim()}`);
  }
  return {
    ok: res.status === 0,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
  };
}

async function ghApi(method, apiPath, body) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "hghubx-test-preview",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const resp = await fetch(`${apiBase}${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: resp.status, ok: resp.ok, data };
}

function isRepoOwner(login) {
  return Boolean(login) && login.toLowerCase() === repoOwner.toLowerCase();
}

export function isNonAppFile(file) {
  return (
    file === ".github" ||
    (file.startsWith(".github/") && !file.startsWith(".github/actions/")) ||
    file === "docs" ||
    file.startsWith("docs/") ||
    file === "i18n" ||
    file.startsWith("i18n/") ||
    file === "sdk" ||
    file.startsWith("sdk/") ||
    /^scripts\/test-[^/]+\.mjs$/.test(file) ||
    file.endsWith(".md")
  );
}

export function isSensitiveBuildControlFile(file) {
  if (file === ".github" || file.startsWith(".github/")) return true;
  if (file === "src-tauri/build.rs" || file === "vite.config.ts") return true;
  if (file.startsWith("scripts/")) {
    if (/^scripts\/test-[^/]+\.mjs$/.test(file) || file.startsWith("scripts/fixtures/")) {
      return false;
    }
    return true;
  }
  return false;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function mergePackageJsonThreeWay(baseObj, oursObj, theirsObj) {
  if (!isPlainObject(baseObj) || !isPlainObject(oursObj) || !isPlainObject(theirsObj)) {
    return { ok: false, reason: "非 JSON 对象" };
  }
  const baseScripts = baseObj.scripts ?? {};
  const oursScripts = oursObj.scripts ?? {};
  const theirsScripts = theirsObj.scripts ?? {};
  if (!isPlainObject(baseScripts) || !isPlainObject(oursScripts) || !isPlainObject(theirsScripts)) {
    return { ok: false, reason: "scripts 结构冲突" };
  }
  const mergedScripts = {};
  const scriptKeys = new Set([
    ...Object.keys(oursScripts),
    ...Object.keys(theirsScripts),
    ...Object.keys(baseScripts),
  ]);
  for (const sk of scriptKeys) {
    const b = baseScripts[sk];
    const o = oursScripts[sk];
    const t = theirsScripts[sk];
    if (o === t) {
      if (o !== undefined) mergedScripts[sk] = o;
    } else if (o === b) {
      if (t !== undefined) mergedScripts[sk] = t;
    } else if (t === b) {
      if (o !== undefined) mergedScripts[sk] = o;
    } else if (sk.startsWith("test:")) {
      if (o !== undefined) mergedScripts[sk] = o;
    } else {
      return { ok: false, reason: `scripts.${sk} 冲突` };
    }
  }

  const merged = {};
  const topKeys = new Set([...Object.keys(oursObj), ...Object.keys(theirsObj), ...Object.keys(baseObj)]);
  for (const key of topKeys) {
    if (key === "scripts") {
      merged.scripts = mergedScripts;
      continue;
    }
    const hasB = Object.prototype.hasOwnProperty.call(baseObj, key);
    const hasO = Object.prototype.hasOwnProperty.call(oursObj, key);
    const hasT = Object.prototype.hasOwnProperty.call(theirsObj, key);
    const b = hasB ? stableStringify(baseObj[key]) : undefined;
    const o = hasO ? stableStringify(oursObj[key]) : undefined;
    const t = hasT ? stableStringify(theirsObj[key]) : undefined;
    if (o === t) {
      if (hasO) merged[key] = oursObj[key];
    } else if (o === b) {
      if (hasT) merged[key] = theirsObj[key];
    } else if (t === b) {
      if (hasO) merged[key] = oursObj[key];
    } else {
      return { ok: false, reason: `字段 ${key} 冲突` };
    }
  }
  if (!Object.prototype.hasOwnProperty.call(merged, "scripts")) {
    merged.scripts = mergedScripts;
  }
  return { ok: true, value: merged };
}

function tryMergePackageJsonInGit() {
  const s1 = git(["show", ":1:package.json"], { allowFail: true });
  const s2 = git(["show", ":2:package.json"], { allowFail: true });
  const s3 = git(["show", ":3:package.json"], { allowFail: true });
  if (!s1.ok || !s2.ok || !s3.ok) {
    return { ok: false, reason: "缺少三方合并版本" };
  }
  let baseObj;
  let oursObj;
  let theirsObj;
  try {
    baseObj = JSON.parse(s1.stdout);
    oursObj = JSON.parse(s2.stdout);
    theirsObj = JSON.parse(s3.stdout);
  } catch {
    return { ok: false, reason: "JSON 解析失败" };
  }
  const res = mergePackageJsonThreeWay(baseObj, oursObj, theirsObj);
  if (!res.ok) return res;
  writeFileSync("package.json", JSON.stringify(res.value, null, 2) + "\n");
  git(["add", "--", "package.json"]);
  return { ok: true };
}

function resolveOursFile(file) {
  const hasOurs = git(["rev-parse", "--verify", `:2:${file}`], { allowFail: true }).ok;
  if (hasOurs) {
    git(["checkout", "--ours", "--", file]);
    git(["add", "--", file]);
  } else {
    git(["rm", "-f", "--ignore-unmatch", "--", file]);
  }
}

function formatConflictList(files) {
  const shown = files.slice(0, 5).map((f) => `\`${f}\``);
  return files.length > 5 ? `${shown.join("、")} 等 ${files.length} 个文件` : shown.join("、");
}

async function ensureTestLabelExists() {
  const check = await ghApi("GET", `/repos/${owner}/${repo}/labels/${encodeURIComponent(TEST_LABEL)}`);
  if (check.status === 404 && !dryRun) {
    await ghApi("POST", `/repos/${owner}/${repo}/labels`, {
      name: TEST_LABEL,
      color: "0e8a16",
      description: "自动合入 test 分支并构建 test-pre 全平台预览包",
    });
  }
}

async function authorHasPriorTestPr(author, excludeNumber) {
  if (isRepoOwner(author)) return true;
  for (let page = 1; page <= 5; page++) {
    const query = `/repos/${owner}/${repo}/issues?creator=${encodeURIComponent(author)}&labels=${encodeURIComponent(TEST_LABEL)}&state=all&per_page=100&page=${page}`;
    const res = await ghApi("GET", query);
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) return false;
    if (res.data.some((item) => item.pull_request && item.number !== excludeNumber)) {
      return true;
    }
    if (res.data.length < 100) return false;
  }
  return false;
}

async function revokeAuthorTestLabels(author, excludeNumber) {
  // 先完整分页收集所有带 test 标签的 PR 编号，避免边删边翻页导致页内位移漏删
  const prNumbers = [];
  for (let page = 1; page <= 20; page++) {
    const query = `/repos/${owner}/${repo}/issues?creator=${encodeURIComponent(author)}&labels=${encodeURIComponent(TEST_LABEL)}&state=all&per_page=100&page=${page}`;
    const res = await ghApi("GET", query);
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) break;
    for (const item of res.data) {
      if (item.pull_request && item.number !== excludeNumber) {
        prNumbers.push(item.number);
      }
    }
    if (res.data.length < 100) break;
  }
  for (const num of prNumbers) {
    console.log(`[test-preview] 移除 @${author} 的 #${num} 上的 ${TEST_LABEL} 标签`);
    if (!dryRun) {
      const del = await ghApi(
        "DELETE",
        `/repos/${owner}/${repo}/issues/${num}/labels/${encodeURIComponent(TEST_LABEL)}`,
      );
      if (!del.ok && del.status !== 404) {
        console.warn(`[test-preview] 移除 #${num} 标签失败（HTTP ${del.status}）`);
      }
    }
  }
}

async function prWasManuallyUnlabeled(prNumber) {
  let lastAction = null;
  for (let page = 1; page <= 5; page++) {
    const res = await ghApi("GET", `/repos/${owner}/${repo}/issues/${prNumber}/events?per_page=100&page=${page}`);
    if (!res.ok || !Array.isArray(res.data)) {
      // 查询失败时保守处理，避免误把人工移除的标签重新贴回
      return true;
    }
    for (const ev of res.data) {
      if ((ev.event === "labeled" || ev.event === "unlabeled") && ev.label?.name === TEST_LABEL) {
        lastAction = ev.event;
      }
    }
    if (res.data.length < 100) break;
  }
  return lastAction === "unlabeled";
}

async function isPrOnlyNonAppFiles(prNumber) {
  const res = await ghApi("GET", `/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100`);
  if (!res.ok || !Array.isArray(res.data) || res.data.length === 0 || res.data.length >= 100) {
    return false;
  }
  return res.data.every((f) => typeof f.filename === "string" && isNonAppFile(f.filename));
}

async function hasActivePreviewBuild(targetSha) {
  if (dryRun || !token) return false;
  const res = await ghApi("GET", `/repos/${owner}/${repo}/actions/workflows/test-preview.yml/runs?per_page=10`);
  if (!res.ok || !Array.isArray(res.data?.workflow_runs)) return false;
  const selfRunId = String(process.env.GITHUB_RUN_ID || "");
  const commitTsSec = targetSha
    ? Number(git(["show", "-s", "--format=%ct", targetSha], { allowFail: true }).stdout || "0")
    : 0;
  const minCreatedMs = commitTsSec > 0 ? commitTsSec * 1000 - 5000 : 0;

  for (const run of res.data.workflow_runs) {
    if (String(run.id) === selfRunId) continue;
    if (!["in_progress", "queued", "waiting", "pending", "requested"].includes(run.status)) continue;
    if (run.event === "workflow_dispatch" && run.display_title && !run.display_title.includes("manual (all)")) {
      continue;
    }
    const createdMs = Date.parse(run.created_at || "");
    if (minCreatedMs > 0 && Number.isFinite(createdMs) && createdMs < minCreatedMs) {
      continue;
    }
    const jobsRes = await ghApi("GET", `/repos/${owner}/${repo}/actions/runs/${run.id}/jobs?per_page=30`);
    if (!jobsRes.ok || !Array.isArray(jobsRes.data?.jobs)) {
      return true;
    }
    const jobs = jobsRes.data.jobs;
    if (jobs.length === 0) return true;
    const prepareJob = jobs.find((j) => j.name === "Prepare test preview metadata");
    const nonPrepareJobs = jobs.filter((j) => j.name !== "Prepare test preview metadata");
    const hasRealBuildJob = nonPrepareJobs.some(
      (j) =>
        ["in_progress", "queued", "waiting", "pending", "requested"].includes(j.status) ||
        (j.status === "completed" && j.conclusion === "success"),
    );
    if (hasRealBuildJob) return true;
    if (prepareJob && prepareJob.status !== "completed") return true;
  }
  return false;
}

async function syncPublishedReleaseNotes(newNotes) {
  if (dryRun || !token) return;
  const newSectionIdx = newNotes.indexOf(PR_SECTION_MARKER);
  if (newSectionIdx < 0) return;
  const newSection = newNotes.slice(newSectionIdx).trim();

  const relRes = await ghApi("GET", `/repos/${owner}/${repo}/releases/tags/test-pre`);
  if (!relRes.ok || !relRes.data?.id) return;
  const oldBody = String(relRes.data.body || "");
  const oldSectionIdx = oldBody.indexOf(PR_SECTION_MARKER);
  if (oldSectionIdx < 0) return;
  const oldSection = oldBody.slice(oldSectionIdx).trim();
  // 保留原说明中的“本次缺失的平台产物”段（若存在），仅对比/刷新 PR 合并与跳过段
  const missingMarker = "\n## 本次缺失的平台产物";
  const missingIdx = oldSection.indexOf(missingMarker);
  const oldPrPart = (missingIdx >= 0 ? oldSection.slice(0, missingIdx) : oldSection).trim();
  const missingSuffix = missingIdx >= 0 ? `\n${oldSection.slice(missingIdx).trim()}\n` : "\n";
  if (oldPrPart === newSection) {
    console.log("[test-preview] test-pre 说明中的 PR 清单无变化，无需刷新");
    return;
  }
  const updatedBody = `${oldBody.slice(0, oldSectionIdx)}${newSection}${missingSuffix}`;
  const patchRes = await ghApi("PATCH", `/repos/${owner}/${repo}/releases/${relRes.data.id}`, {
    body: updatedBody,
  });
  if (patchRes.ok) {
    console.log("[test-preview] 已原地刷新 test-pre 说明中的 PR 合并/跳过清单");
  } else {
    console.warn(`[test-preview] 刷新 test-pre 说明失败（HTTP ${patchRes.status}）`);
  }
}

let autoLabeledPrNumber = process.env.AUTO_LABELED_PR ? Number(process.env.AUTO_LABELED_PR) || null : null;
let revokedAuthor = (process.env.REVOKED_AUTHOR || "").trim().toLowerCase() || null;

async function handlePullRequestGate(event) {
  const action = event.action || "";
  const pr = event.pull_request;
  if (!pr) return true;
  const author = pr.user?.login || "";
  const prLabels = (pr.labels || []).map((l) => l.name);
  const baseRef = pr.base?.ref || "";

  if (action === "unlabeled") {
    if (event.label?.name !== TEST_LABEL) {
      console.log(`[test-preview] 忽略非 ${TEST_LABEL} 标签变更：${event.label?.name || ""}`);
      return false;
    }
    if (isRepoOwner(author)) {
      console.log(`[test-preview] 仓库所有者 @${author} 移除了 #${pr.number} 的 ${TEST_LABEL} 标签，仅移出该 PR，不清理历史标签`);
      return !baseRef || baseRef === "main";
    }
    if (author) {
      revokedAuthor = author.toLowerCase();
      console.log(`[test-preview] #${pr.number} 取消了 ${TEST_LABEL} 标签，清理 @${author} 的历史继承标记`);
      await revokeAuthorTestLabels(author, pr.number);
    }
    return true;
  }

  if (action === "edited") {
    if (!event.changes?.base) {
      console.log(`[test-preview] #${pr.number} 仅编辑了标题或正文，跳过同步`);
      return false;
    }
    const prevBase = event.changes.base?.ref?.from || "";
    if (baseRef !== "main") {
      if (prevBase === "main" && prLabels.includes(TEST_LABEL)) {
        console.log(`[test-preview] #${pr.number} 目标分支从 main 改为 ${baseRef}，触发重建 test 分支`);
        return true;
      }
      console.log(`[test-preview] #${pr.number} 目标分支变更为 ${baseRef}（非 main），跳过`);
      return false;
    }
    // 目标分支刚切回 main，按开启/就绪逻辑判断是否继承标签
  } else if (baseRef && baseRef !== "main") {
    console.log(`[test-preview] #${pr.number} 目标分支为 ${baseRef}（非 main），跳过自动贴标与合流`);
    return false;
  }

  if (action === "labeled") {
    if (event.label?.name !== TEST_LABEL) {
      console.log(`[test-preview] 忽略非 ${TEST_LABEL} 标签变更：${event.label?.name || ""}`);
      return false;
    }
    if (pr.draft) {
      console.log(`[test-preview] #${pr.number} 当前为 Draft 草稿状态，暂不合入 test 分支`);
      return false;
    }
    autoLabeledPrNumber = pr.number;
    return true;
  }

  if (["opened", "reopened", "ready_for_review", "synchronize", "edited"].includes(action)) {
    if (pr.draft) {
      console.log(`[test-preview] #${pr.number} 当前为 Draft 草稿状态，暂不自动继承或合入 test 分支`);
      return false;
    }
    let hasTest = prLabels.includes(TEST_LABEL);
    if (!hasTest) {
      if (action === "synchronize" && (await prWasManuallyUnlabeled(pr.number))) {
        console.log(`[test-preview] #${pr.number} 曾被手动移除 ${TEST_LABEL} 标签，synchronize 不自动重新贴标`);
        return false;
      }
      if (await isPrOnlyNonAppFiles(pr.number)) {
        console.log(`[test-preview] #${pr.number} 仅涉及文档、工作流、测试脚本或 SDK 声明，不自动贴 ${TEST_LABEL} 标签`);
        return false;
      }
      if (author && (await authorHasPriorTestPr(author, pr.number))) {
        console.log(`[test-preview] @${author} 具备 ${TEST_LABEL} 信任资格，自动为 #${pr.number} 继承 ${TEST_LABEL} 标签`);
        if (!dryRun) {
          await ensureTestLabelExists();
          await ghApi("POST", `/repos/${owner}/${repo}/issues/${pr.number}/labels`, {
            labels: [TEST_LABEL],
          });
        }
        hasTest = true;
        autoLabeledPrNumber = pr.number;
      }
    }
    if (!hasTest) {
      console.log(`[test-preview] #${pr.number} (@${author}) 未携带 ${TEST_LABEL} 标签，跳过自动合流`);
      return false;
    }
    return true;
  }

  if (action === "closed" || action === "converted_to_draft") {
    if (!prLabels.includes(TEST_LABEL)) {
      console.log(`[test-preview] 关闭/转草稿的 #${pr.number} 未携带 ${TEST_LABEL} 标签，无需重建 test`);
      return false;
    }
    return true;
  }

  return false;
}

async function runSync() {
  git(["fetch", "origin", "main"]);
  const hasRemoteTest = git(["fetch", "origin", "refs/heads/test:refs/remotes/origin/test"], { allowFail: true }).ok;
  const oldSha = hasRemoteTest
    ? git(["rev-parse", "refs/remotes/origin/test"], { allowFail: true }).stdout
    : "";
  const oldTree = hasRemoteTest
    ? git(["rev-parse", "refs/remotes/origin/test^{tree}"], { allowFail: true }).stdout
    : "";
  const hasTestPreTag = git(["fetch", "origin", "refs/tags/test-pre:refs/remotes/origin/tags/test-pre"], { allowFail: true }).ok;
  const publishedTree = hasTestPreTag
    ? git(["rev-parse", "refs/remotes/origin/tags/test-pre^{tree}"], { allowFail: true }).stdout
    : "";

  const openRes = await ghApi("GET", `/repos/${owner}/${repo}/pulls?state=open&base=main&per_page=100`);
  if (!openRes.ok || !Array.isArray(openRes.data)) {
    throw new Error(`[test-preview] 拉取 Open PR 列表失败（HTTP ${openRes.status}）`);
  }

  const candidates = openRes.data
    .filter(
      (p) =>
        !p.draft &&
        (p.user?.login || "").toLowerCase() !== revokedAuthor &&
        ((p.labels || []).some((l) => l.name === TEST_LABEL) || p.number === autoLabeledPrNumber),
    )
    .sort((a, b) => a.number - b.number);

  git(["checkout", "-B", "test", "origin/main"]);

  const mainSha = git(["rev-parse", "origin/main"]).stdout;
  const merged = [];
  const skipped = [];

  for (const pr of candidates) {
    const author = pr.user?.login || "unknown";
    const fetched = git(["fetch", "origin", `refs/pull/${pr.number}/head`], { allowFail: true });
    if (!fetched.ok) {
      skipped.push(`#${pr.number} ${pr.title}（@${author}）：拉取 PR 头提交失败`);
      continue;
    }
    const diffFiles = git(["diff", "--name-only", "origin/main...FETCH_HEAD"]).stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!isRepoOwner(author)) {
      const sensitive = diffFiles.filter(isSensitiveBuildControlFile);
      if (sensitive.length > 0) {
        skipped.push(
          `#${pr.number} ${pr.title}（@${author}）：外部 PR 涉及构建/工作流敏感文件（${formatConflictList(sensitive)}），按安全规则跳过`,
        );
        continue;
      }
    }
    if (diffFiles.length === 0) {
      skipped.push(`#${pr.number} ${pr.title}（@${author}）：相对 main 无文件变更，已跳过`);
      continue;
    }
    if (diffFiles.every(isNonAppFile)) {
      skipped.push(`#${pr.number} ${pr.title}（@${author}）：仅涉及文档、工作流、测试脚本或 SDK 声明变更，不影响客户端构建，已跳过`);
      continue;
    }

    const mergeRes = git(
      [
        "-c", "user.name=github-actions[bot]",
        "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "merge", "--no-ff", "--no-edit", "-m", `Merge PR #${pr.number} into test`, "FETCH_HEAD",
      ],
      { allowFail: true },
    );

    if (mergeRes.ok) {
      const headShort = (pr.head?.sha || "").slice(0, 7);
      merged.push(`#${pr.number} ${pr.title}（@${author}${headShort ? `，\`${headShort}\`` : ""}）`);
      continue;
    }

    const unmerged = git(["diff", "--name-only", "--diff-filter=U"], { allowFail: true }).stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const hasPkgConflict = unmerged.includes("package.json");
    const autoOursFiles = unmerged.filter((f) => f !== "package.json" && isNonAppFile(f));
    const blockingFiles = unmerged.filter((f) => f !== "package.json" && !isNonAppFile(f));

    if (unmerged.length === 0 || blockingFiles.length > 0) {
      git(["merge", "--abort"], { allowFail: true });
      const detail =
        blockingFiles.length > 0
          ? `（冲突文件：${formatConflictList(blockingFiles)}）`
          : mergeRes.stderr
            ? `（${mergeRes.stderr.split("\n")[0]}）`
            : "";
      console.log(`[test-preview] #${pr.number} 合并冲突已跳过${detail}`);
      skipped.push(`#${pr.number} ${pr.title}（@${author}）：与当前测试基线存在代码冲突${detail}，已跳过`);
      continue;
    }

    if (hasPkgConflict) {
      const pkgMerge = tryMergePackageJsonInGit();
      if (!pkgMerge.ok) {
        git(["merge", "--abort"], { allowFail: true });
        const detail = `（冲突文件：\`package.json\`：${pkgMerge.reason}）`;
        console.log(`[test-preview] #${pr.number} package.json 合并冲突已跳过${detail}`);
        skipped.push(`#${pr.number} ${pr.title}（@${author}）：与当前测试基线存在代码冲突${detail}，已跳过`);
        continue;
      }
    }

    for (const file of autoOursFiles) {
      resolveOursFile(file);
    }

    const remaining = git(["diff", "--name-only", "--diff-filter=U"], { allowFail: true }).stdout.trim();
    if (remaining) {
      git(["merge", "--abort"], { allowFail: true });
      const remFiles = remaining.split("\n").map((s) => s.trim()).filter(Boolean);
      skipped.push(`#${pr.number} ${pr.title}（@${author}）：与当前测试基线存在代码冲突（冲突文件：${formatConflictList(remFiles)}），已跳过`);
      continue;
    }

    const commitRes = git(
      [
        "-c", "user.name=github-actions[bot]",
        "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
        "commit", "--no-edit",
      ],
      { allowFail: true },
    );
    if (commitRes.ok) {
      const resolvedList = [...(hasPkgConflict ? ["package.json"] : []), ...autoOursFiles];
      console.log(`[test-preview] #${pr.number} 已自动解决非构建文件冲突并合入：${resolvedList.join(", ")}`);
      const headShort = (pr.head?.sha || "").slice(0, 7);
      merged.push(`#${pr.number} ${pr.title}（@${author}${headShort ? `，\`${headShort}\`` : ""}）`);
    } else {
      git(["merge", "--abort"], { allowFail: true });
      skipped.push(`#${pr.number} ${pr.title}（@${author}）：自动解决非构建文件冲突后提交失败，已跳过`);
    }
  }

  const testSha = git(["rev-parse", "HEAD"]).stdout;
  const newTree = git(["rev-parse", "HEAD^{tree}"]).stdout;
  let shouldBuild = false;
  let effectiveSha = testSha;

  if (merged.length === 0) {
    const treeChanged = Boolean(oldTree && oldTree !== newTree);
    if (treeChanged && !dryRun) {
      git(["push", "--force", "origin", "HEAD:refs/heads/test"]);
      console.log("[test-preview] 当前无带 test 标签的活跃 PR，已将 test 分支重置回 main");
    } else if (newTree === oldTree && oldSha) {
      effectiveSha = oldSha;
    }
    if (eventName === "workflow_dispatch") {
      if (!oldSha && !dryRun) {
        git(["push", "--force", "origin", "HEAD:refs/heads/test"]);
      }
      shouldBuild = true;
    } else if (hasTestPreTag && publishedTree && publishedTree !== newTree) {
      if (!treeChanged && (await hasActivePreviewBuild(effectiveSha))) {
        console.log("[test-preview] 当前已有 Test Preview 构建进行中，保持原构建不中断");
        shouldBuild = false;
      } else {
        console.log("[test-preview] test-pre 产物树与当前 main 不一致，触发重建以清理已撤回的测试 PR");
        if (!hasRemoteTest && !dryRun) {
          git(["push", "--force", "origin", "HEAD:refs/heads/test"]);
        }
        shouldBuild = true;
      }
    } else {
      shouldBuild = false;
    }
  } else if (newTree === oldTree && eventName !== "workflow_dispatch") {
    effectiveSha = oldSha || testSha;
    if (publishedTree === newTree) {
      console.log("[test-preview] test 分支与 test-pre 产物树一致，无需重复构建");
      shouldBuild = false;
    } else if (await hasActivePreviewBuild(effectiveSha)) {
      console.log("[test-preview] 当前已有 Test Preview 构建进行中，保持原构建不中断");
      shouldBuild = false;
    } else {
      console.log("[test-preview] test 分支尚未发布到 test-pre 且无运行中构建，触发补建");
      if (!oldSha && !dryRun) {
        git(["push", "--force", "origin", "HEAD:refs/heads/test"]);
      }
      shouldBuild = true;
    }
  } else {
    if (newTree === oldTree && oldSha) {
      effectiveSha = oldSha;
    } else if (!dryRun) {
      git(["push", "--force", "origin", "HEAD:refs/heads/test"]);
    }
    shouldBuild = true;
  }

  const nowUtc = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const lines = [
    `# HGhubX Test Preview`,
    ``,
    `基于 \`main\`（\`${mainSha.slice(0, 7)}\`）自动合成的全平台预览构建（更新时间：\`${nowUtc}\`，测试提交：\`${effectiveSha.slice(0, 7)}\`）。`,
    `> 此预发布仅供功能尝鲜与真机回归验证，不抢占正式版 Latest，也不会触发正式版客户端自动更新提示。`,
    ``,
    `${PR_SECTION_MARKER}（${merged.length}）`,
    ...(merged.length > 0 ? merged.map((item, i) => `${i + 1}. ${item}`) : [`- 无（当前直接基于 \`main\` 构建）`]),
  ];
  if (skipped.length > 0) {
    lines.push(``, `## 自动跳过的 PR（${skipped.length}）`, ...skipped.map((item) => `- ${item}`));
  }
  lines.push(``);
  const notes = lines.join("\n");
  writeFileSync(notesOutPath, notes);
  appendSummary(notes);

  if (!shouldBuild && hasTestPreTag && publishedTree === newTree) {
    await syncPublishedReleaseNotes(notes);
  }

  setOutput("should_build", shouldBuild ? "true" : "false");
  setOutput("commit_sha", effectiveSha);
  setOutput("short_sha", effectiveSha.slice(0, 7));
  setOutput("merged_count", String(merged.length));
}

async function main() {
  const event = eventPath && existsSync(eventPath) ? JSON.parse(readFileSync(eventPath, "utf8")) : {};
  await ensureTestLabelExists();

  if (mode === "gate") {
    const proceed = eventName === "pull_request_target" ? await handlePullRequestGate(event) : true;
    setOutput("proceed", proceed ? "true" : "false");
    setOutput("auto_labeled_pr", autoLabeledPrNumber ? String(autoLabeledPrNumber) : "");
    setOutput("revoked_author", revokedAuthor || "");
    return;
  }

  if (mode === "all" && eventName === "pull_request_target") {
    const proceed = await handlePullRequestGate(event);
    if (!proceed) {
      setOutput("should_build", "false");
      return;
    }
  }

  await runSync();
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
