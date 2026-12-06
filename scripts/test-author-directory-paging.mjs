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
  // The source returns twelve authors per page while the client requests one
  // hundred: the directory must stitch the page boundary instead of dropping it.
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
  const loadMore = authorsPage.getByRole("button", { name: "加载更多", exact: true });

  await chips.nth(99).waitFor({ timeout: 10000 });
  assert.equal(await chips.count(), 100, "first batch stops at one hundred authors");
  assert.equal(await authorsPage.locator("[data-author-total]").getAttribute("data-author-total"), "260", "header keeps the source total");
  assert.ok((await authorsPage.innerText()).includes("100 / 260 位"), "footer reports the loaded fraction");
  assert.equal(await loadMore.count(), 1, "a load-more button is present instead of endless scrolling");
  await loadMore.scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  await page.screenshot({ path: join(output, "author-page-100.png"), animations: "disabled" });

  await loadMore.click();
  await chips.nth(199).waitFor({ timeout: 10000 });
  assert.equal(await chips.count(), 200, "second batch reaches two hundred authors");
  assert.ok((await authorsPage.innerText()).includes("200 / 260 位"), "footer advances to two hundred");
  const firstTwoHundred = await chipIds(chips);
  assert.equal(firstTwoHundred[100], "200", "the second batch starts on the tenth site page's fifth author");
  assert.equal(new Set(firstTwoHundred).size, 200, "no duplicate authors at the page boundary");
  assert.equal(await page.evaluate(() => window.__AUTHOR_DIRECTORY_CALLS__()), 17,
    "the second batch reuses the cached eighth author from site page nine");

  await loadMore.click();
  await chips.nth(259).waitFor({ timeout: 10000 });
  assert.equal(await chips.count(), 260, "the last batch keeps every remaining author");
  assert.equal(await loadMore.count(), 0, "the button disappears once the source is exhausted");
  const allIds = await chipIds(chips);
  assert.equal(new Set(allIds).size, 260, "all authors are unique");
  assert.equal(allIds[0], "100", "the first author stays first");
  assert.equal(allIds[259], "359", "the last author stays last");
  await page.screenshot({ path: join(output, "author-page-complete.png"), animations: "disabled" });

  assert.equal(await page.evaluate(() => window.__AUTHOR_DIRECTORY_CALLS__()), 22,
    "the last batch only requests the remaining site pages");
  const callsBeforeBack = await page.evaluate(() => window.__AUTHOR_DIRECTORY_CALLS__());
  await authorsPage.locator(".ios-subpage-bar button").first().click();
  await region.getByRole("button", { name: "全部作者 ›" }).waitFor({ timeout: 8000 });
  await region.getByRole("button", { name: "全部作者 ›" }).click();
  await authorsPage.locator("[data-author-id]").nth(259).waitFor({ timeout: 8000 });
  assert.equal(await authorsPage.locator("[data-author-id]").count(), 260, "reopening the page restores all cached authors");
  const callsAfterBack = await page.evaluate(() => window.__AUTHOR_DIRECTORY_CALLS__());
  assert.equal(callsAfterBack, callsBeforeBack, "reopening does not refetch any source page");

  console.log("PASS: author-directory-paging (14 checks)");
} finally {
  await browser?.close();
  await vite?.close();
}
