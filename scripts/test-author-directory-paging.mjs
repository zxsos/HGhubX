import assert from "node:assert/strict";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = fileURLToPath(new URL("../test-results/author-directory-paging/", import.meta.url));
let vite, browser;

const chipIds = locator => locator.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-author-id")));

try {
  await mkdir(output, { recursive: true });
  vite = await createServer({
    root,
    optimizeDeps: { entries: ["tests/search-nav-reset.html"] },
    server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false },
  });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  let executablePath = process.env.BROWSER_EXECUTABLE;
  if (!executablePath) {
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
      if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
    }
  }
  browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({
    viewport: { width: 430, height: 932 },
    userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    isMobile: true,
    hasTouch: true,
  });
  await context.addInitScript(installFixture, {
    theme: "dark",
    titles: ["示例视频"],
    authorPageSize: 12,
    authorTotal: 260,
  });
  const page = await context.newPage();
  page.on("pageerror", error => { throw error; });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(origin).origin) return route.continue();
    return route.abort();
  });
  await page.goto(new URL("/tests/search-nav-reset.html", origin).href, { waitUntil: "domcontentloaded" });
  await page.locator(".hg-tabbar .ios-mobile-nav-item").filter({ hasText: "搜索" }).click();

  const region = page.getByRole("region", { name: "热门作者" });
  await region.getByRole("button", { name: "全部作者 ›" }).waitFor({ timeout: 8000 });
  await region.getByRole("button", { name: "全部作者 ›" }).click();
  const authorsPage = page.locator(".ios-page").filter({ has: page.getByRole("heading", { name: "作者", exact: true }) });
  const chips = authorsPage.locator("[data-author-id]");
  const pager = authorsPage.locator("[data-pager]");

  await chips.nth(99).waitFor({ timeout: 10000 });
  assert.equal(await chips.count(), 100, "page one stops at one hundred authors");
  assert.equal(await authorsPage.locator("[data-author-total]").getAttribute("data-author-total"), "260", "header keeps the source total");
  assert.equal(await pager.getAttribute("data-page"), "1", "pager starts on page one");
  assert.equal(await pager.getAttribute("data-pages"), "3", "pager reports three UI pages");
  assert.equal(await authorsPage.getByRole("button", { name: "加载更多", exact: true }).count(), 0, "the old load-more control is gone");
  assert.equal(await authorsPage.getByText("1,801–1,900 位", { exact: true }).count(), 0, "the page range line is not rendered");

  const metrics = await pager.evaluate((node) => {
    const buttons = node.querySelectorAll("button");
    const input = node.querySelector(".pager-capsule__input");
    const total = node.querySelector(".pager-capsule__total");
    const leftButton = buttons[0].getBoundingClientRect();
    const rightButton = buttons[1].getBoundingClientRect();
    const inputBox = input.getBoundingClientRect();
    const totalBox = total.getBoundingClientRect();
    return {
      leftGap: inputBox.left - leftButton.right,
      rightGap: rightButton.left - totalBox.right,
      inputSize: getComputedStyle(input).fontSize,
      totalSize: getComputedStyle(total).fontSize,
    };
  });
  assert.ok(Math.abs(metrics.leftGap - metrics.rightGap) < 0.75,
    `page group is centered (left ${metrics.leftGap}, right ${metrics.rightGap})`);
  assert.equal(metrics.inputSize, metrics.totalSize, "page number and total use the same font size");
  await page.mouse.move(4, 4);
  await page.screenshot({ path: join(output, "author-page-1.png"), animations: "disabled" });

  await pager.getByRole("button", { name: "下一页" }).click();
  await page.waitForFunction(() => document.querySelector("[data-pager]")?.getAttribute("data-page") === "2");
  await authorsPage.locator('[data-author-id="200"]').waitFor({ timeout: 10000 });
  assert.equal(await chips.count(), 100, "page two also stops at one hundred authors");
  const pageTwoIds = await chipIds(chips);
  assert.equal(pageTwoIds[0], "200", "page two starts on the tenth site page's fifth author");
  assert.equal(pageTwoIds[99], "299", "page two ends on the correct author");
  assert.equal(new Set(pageTwoIds).size, 100, "page two has no duplicate authors");

  await pager.locator(".pager-capsule__input").click();
  await pager.locator(".pager-capsule__input").fill("3");
  await pager.locator(".pager-capsule__input").press("Enter");
  await page.waitForFunction(() => document.querySelector("[data-pager]")?.getAttribute("data-page") === "3");
  await authorsPage.locator('[data-author-id="359"]').waitFor({ timeout: 10000 });
  assert.equal(await chips.count(), 60, "the last page keeps the remaining sixty authors");
  assert.equal(await pager.getByRole("button", { name: "下一页" }).isDisabled(), true, "next is disabled on the last page");
  assert.equal(await page.evaluate(() => window.__AUTHOR_DIRECTORY_CALLS__()), 22,
    "the three pages reuse the source-page boundary cache");

  await page.mouse.move(4, 4);
  await page.screenshot({ path: join(output, "author-page-3.png"), animations: "disabled" });

  await pager.locator(".pager-capsule__input").click();
  await pager.locator(".pager-capsule__input").fill("1");
  await pager.locator(".pager-capsule__input").press("Enter");
  await page.waitForFunction(() => document.querySelector("[data-pager]")?.getAttribute("data-page") === "1");
  await authorsPage.locator('[data-author-id="100"]').waitFor({ timeout: 10000 });
  assert.equal(await page.evaluate(() => window.__AUTHOR_DIRECTORY_CALLS__()), 22,
    "jumping back to page one uses the cached source pages");

  console.log("PASS: author-directory-paging (16 checks)");
} finally {
  await browser?.close();
  await vite?.close();
}
