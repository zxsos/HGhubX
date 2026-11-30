import assert from "node:assert/strict";
import { access, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = new URL("../test-results/category-official-preview/", import.meta.url);
await mkdir(output, { recursive: true });

const originalTitles = Array.from({ length: 6 }, (_, index) => `示例原创 ${index + 1}`);
const featuredTitles = Array.from({ length: 6 }, (_, index) => `示例推荐 ${index + 1}`);
const newestTitles = Array.from({ length: 10 }, (_, index) => `示例上新 ${index + 1}`);
const hotTitles = Array.from({ length: 10 }, (_, index) => `示例热播 ${index + 1}`);
const postTitles = Array.from({ length: 8 }, (_, index) => `示例帖子 ${index + 1}`);
const allTitles = [...originalTitles, ...featuredTitles, ...newestTitles, ...hotTitles, ...postTitles];
const ranges = {
  "home-original": [0, 6],
  "home-featured": [6, 12],
  "home-newest": [12, 22],
  "home-hot": [22, 32],
  "short-a": [22, 32],
  "short-b": [12, 22],
  "originals": [0, 10],
  "newest": [12, 22],
};

const beforeCatalog = {
  shortcuts: [
    { id: "newest", label: "最近上新", icon: "clock" },
    { id: "recommend", label: "热门推荐", icon: "star" },
  ],
  channels: [
    { id: "short-a", label: "短剧频道", icon: "film", sorts: ["latest", "hot_window", "random"], preview: { limit: 8, moreLabel: "全部" } },
    { id: "short-b", label: "漫剧频道", icon: "spark", sorts: ["latest", "hot_window", "random"], preview: { limit: 8, moreLabel: "全部" } },
    { id: "originals", label: "原创频道", icon: "award", preview: { limit: 8, moreLabel: "全部" } },
    { id: "legacy-posts", label: "旧帖子", kind: "post", icon: "flame", sorts: ["latest"] },
  ],
};

const afterCatalog = {
  showDefaultPosts: false,
  shortcuts: [
    { id: "short-a", label: "AI短剧", icon: "film", sorts: ["latest", "hot_window", "random"] },
    { id: "short-b", label: "AI漫剧", icon: "spark", sorts: ["latest", "hot_window", "random"] },
  ],
  channels: [
    { id: "originals", label: "原创频道", icon: "award", sorts: ["全部", "分类一", "分类二"], preview: { cate: "home-original", limit: 20, moreLabel: "查看全部", moreCate: "originals" } },
    { id: "featured", label: "精选推荐", icon: "star", preview: { cate: "home-featured", limit: 20, moreLabel: "更多推荐", moreCate: "recommend", moreName: "热门推荐" } },
    { id: "newest", label: "最近上新", icon: "clock", preview: { cate: "home-newest", limit: 20, moreLabel: "全部上新", moreCate: "newest" } },
    { id: "hot", label: "热播短剧", icon: "flame", preview: { cate: "home-hot", limit: 20, moreLabel: "更多热播", moreKind: "ranks" } },
  ],
};

const expect = {
  "原创频道": { count: 6, more: "查看全部" },
  "精选推荐": { count: 6, more: "更多推荐" },
  "最近上新": { count: 10, more: "全部上新" },
  "热播短剧": { count: 10, more: "更多热播" },
};

let vite, browser;
const report = { checks: [], errors: [] };
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  let executablePath = process.env.BROWSER_EXECUTABLE;
  if (!executablePath) {
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/local/bin/chromium"]) {
      if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
    }
  }
  browser = await chromium.launch({ headless: true, executablePath });

  const capture = async (catalog, name, verify, { wide = false, full = false, width = 390, height = 844 } = {}) => {
    const context = await browser.newContext({
      viewport: { width, height },
      userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
      isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    });
    await context.addInitScript(installFixture, { theme: "dark", titles: allTitles, finished: allTitles.map((_, index) => index % 3 === 0) });
    await context.addInitScript(({ catalog, ranges, postTitles }) => {
      const original = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
        if (command === "api_category") {
          const result = await original(command, args);
          const range = ranges[args.cate];
          if (result && Array.isArray(result.items)) {
            const selected = range ? result.items.slice(range[0], range[1]) : result.items;
            result.items = selected.slice(0, Number(args.size) || selected.length);
          }
          return result;
        }
        if (command === "api_posts") {
          const result = await original(command, args);
          if (result && Array.isArray(result.items)) {
            result.items = result.items.slice(32, 40).map((card, index) => ({ ...card, title: postTitles[index] })).slice(0, Number(args.size) || 8);
          }
          return result;
        }
        if (command === "api_post_category") {
          const result = await original(command, args);
          if (result && Array.isArray(result.items)) {
            result.items = result.items.slice(32, 40).map((card, index) => ({ ...card, title: postTitles[index] })).slice(0, Number(args.size) || 8);
          }
          return result;
        }
        if (command === "source_state") {
          const state = await original(command, args);
          state.sources[0].catalog.shortcuts = catalog.shortcuts;
          state.sources[0].catalog.channels = catalog.channels;
          state.sources[0].capabilities.catalog.showDefaultPosts = catalog.showDefaultPosts ?? true;
          return state;
        }
        return original(command, args);
      };
    }, { catalog, ranges, postTitles });

    const page = await context.newPage();
    page.on("pageerror", error => report.errors.push(`${name}: ${error.message}`));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(origin).origin) return route.continue();
      return route.abort();
    });
    await page.goto(new URL(`/tests/category-hitbox.html${wide ? "?wide=1" : ""}`, origin).href, { waitUntil: "networkidle" });
    const firstHeading = catalog.channels[0].label;
    await page.getByRole("heading", { name: firstHeading, exact: true }).waitFor({ timeout: 8000 });
    await page.waitForTimeout(600);
    if (full && !wide) {
      await page.addStyleTag({ content: `
        html, body, #root { height: auto !important; min-height: 100% !important; overflow: visible !important; }
        .ios-page { position: static !important; height: auto !important; overflow: visible !important; }
        .ios-page > .scroll-y { overflow: visible !important; height: auto !important; max-height: none !important; }
      ` });
      await page.waitForTimeout(150);
    }
    if (wide) {
      await page.addStyleTag({ content: `
        html, body, #root { height: auto !important; min-height: 100% !important; overflow: visible !important; }
        .ios-page { position: static !important; height: auto !important; overflow: visible !important; }
        .ios-page > .scroll-y { overflow: visible !important; height: auto !important; max-height: none !important; max-width: none !important; }
        .ios-page > .shrink-0 { max-width: none !important; }
        .ios-row-card { width: 150px !important; }
        .ios-shelf-rail { gap: 12px !important; }
        .ios-shelf-arrow { display: none !important; }
      ` });
      await page.waitForTimeout(200);
    }
    if (verify) {
      for (const [label, expected] of Object.entries(expect)) {
        const section = page.locator(`section[aria-label="${label}"]`);
        assert.equal(await section.locator(".ios-row-card").count(), expected.count, `${label} preview count`);
        const button = section.getByRole("button", { name: new RegExp(expected.more) });
        assert.equal(await button.count(), 1, `${label} has one action`);
        assert.equal((await button.innerText()).trim(), expected.more, `${label} more label`);
      }
      const postSection = page.locator('section[aria-label="图文帖子"]');
      assert.equal(await postSection.count(), 0, "default post shelf folded into blog");
      assert.equal(await page.getByText("4 个频道", { exact: true }).count(), 1, "channel count excludes posts");
      const originalSection = page.locator('section[aria-label="原创频道"]');
      const episodeLabels = await originalSection.locator(".ios-poster-ep").allInnerTexts();
      assert.equal(episodeLabels[0].trim(), "全 24 集", "finished card shows the total episode count");
      assert.equal(episodeLabels[1].trim(), "更新至 24 集", "ongoing card shows the update progress");
      const viewLabels = await originalSection.locator(".ios-poster-views").allInnerTexts();
      assert.equal(viewLabels.length, 6, "every video card shows the play count");
      assert.ok(viewLabels.every(text => text.trim() === "28.6万"), `video cards show formatted play counts: ${JSON.stringify(viewLabels)}`);
      const links = page.locator(".ios-category-entry-grid .ios-collection-link");
      const linkLabels = await links.allInnerTexts();
      assert.deepEqual(linkLabels.map(text => text.trim()), ["AI短剧", "AI漫剧", "博客", "专题", "标签", "作者"], "two primary shortcuts above four compact utilities");
      const linkTops = await links.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().top)));
      assert.equal(new Set(linkTops.slice(0, 2)).size, 1, "primary row shares a top edge");
      assert.equal(new Set(linkTops.slice(2, 6)).size, 1, "utility row shares a top edge");
      assert.ok(linkTops[2] > linkTops[0], "utility row stacks below primaries");
      const linkWidths = await links.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width));
      assert.ok(linkWidths[0] > linkWidths[2] * 1.8, "primary shortcuts are double width");
      assert.ok(linkWidths[1] > linkWidths[2] * 1.8, "both primary shortcuts are double width");
      assert.equal(await page.getByText("博客", { exact: true }).count(), 1, "blog shortcut");
      assert.equal(await page.getByText("最近上新", { exact: true }).count(), 1, "最近上新 remains as a channel");
      assert.equal(await page.getByText("热门推荐", { exact: true }).count(), 0, "old top shortcut removed");
      assert.equal(await page.getByText("旧帖子", { exact: true }).count(), 0, "legacy gossip channel removed");
      report.checks.push("official four-section layout", "6/6/10/10 preview counts", "more labels", "two primary shortcuts above four compact utilities", "blog shortcut enters posts", "default post shelf removed", "episode totals and update progress", "play counts on every video card");
    }
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 420) {
        window.scrollTo(0, y);
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(250);
    const file = fileURLToPath(new URL(`${name}.png`, output));
    await page.screenshot({ path: file, fullPage: true });
    if (verify) {
      await page.getByRole("button", { name: /更多推荐/ }).click();
      await page.waitForTimeout(300);
      assert.equal(await page.locator("[data-test-stack-names]").getAttribute("data-test-stack-names"), "热门推荐", "featured more keeps the official 热门推荐 title");
      report.checks.push("更多推荐 keeps 热门推荐 title");
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("heading", { name: firstHeading, exact: true }).waitFor({ timeout: 8000 });
      await page.waitForTimeout(500);
      await page.getByRole("button", { name: /更多热播/ }).click();
      await page.waitForTimeout(300);
      assert.equal(await page.locator("[data-test-stack]").getAttribute("data-test-stack"), "ranks", "hot more opens the ranking page");
      report.checks.push("更多热播 opens ranks");
    }
    if (name === "after") {
      const scroller = page.locator(".ios-page > .scroll-y");
      const frames = [
        ["after-mobile-top.png", 0],
        ["after-mobile-middle.png", "newest"],
        ["after-mobile-bottom.png", "max"],
      ];
      for (const [frame, target] of frames) {
        await scroller.evaluate((element, value) => {
          if (value === "max") element.scrollTop = element.scrollHeight - element.clientHeight;
          else if (value === "newest") {
            const section = document.querySelector('section[aria-label="最近上新"]');
            if (section) element.scrollTop += section.getBoundingClientRect().top - 96;
          } else element.scrollTop = 0;
        }, target);
        await page.waitForTimeout(250);
        await page.screenshot({ path: fileURLToPath(new URL(frame, output)) });
      }
    }
    await context.close();
    return file;
  };

  const before = await capture(beforeCatalog, "before");
  const after = await capture(afterCatalog, "after", true);
  const beforeWide = await capture(beforeCatalog, "before-wide", false, { wide: true, width: 1800, height: 1100 });
  const afterWide = await capture(afterCatalog, "after-wide", false, { wide: true, width: 1800, height: 1100 });
  const afterMobileFull = await capture(afterCatalog, "after-mobile-full", false, { full: true });
  report.before = before;
  report.after = after;
  report.beforeWide = beforeWide;
  report.afterWide = afterWide;
  report.afterMobileFull = afterMobileFull;
  assert.deepEqual(report.errors, []);
  report.passed = true;
  console.log(`PASS: category official preview (${report.checks.length} checks)`);
  console.log(JSON.stringify({ before, after, beforeWide, afterWide, afterMobileFull }, null, 2));
} catch (error) {
  report.failure = String(error?.stack || error);
  process.exitCode = 1;
  console.error(report.failure);
} finally {
  await writeFile(fileURLToPath(new URL("report.json", output)), JSON.stringify(report, null, 2));
  await browser?.close();
  await vite?.close();
}
