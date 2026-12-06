import assert from "node:assert/strict";
import { access, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = new URL("../test-results/author-directory-paging/", import.meta.url);
await mkdir(output, { recursive: true });

let vite, browser;
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false, hmr: false } });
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
    authorTotal: 5320,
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
  const pager = authorsPage.locator("[data-pager]");
  await pager.waitFor({ timeout: 10000 });
  assert.equal(await pager.getAttribute("data-pages"), "54", "5,320 authors produce fifty-four UI pages");

  await pager.locator(".pager-capsule__input").click();
  await pager.locator(".pager-capsule__input").fill("19");
  await pager.locator(".pager-capsule__input").press("Enter");
  await page.waitForFunction(() => document.querySelector("[data-pager]")?.getAttribute("data-page") === "19");
  await authorsPage.locator('[data-author-id="1900"]').waitFor({ timeout: 10000 });
  const ids = await authorsPage.locator("[data-author-id]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-author-id")));
  assert.equal(ids.length, 100, "page nineteen has one hundred authors");
  assert.equal(ids[0], "1900", "page nineteen starts at author index 1,800");
  assert.equal(ids[99], "1999", "page nineteen ends at author index 1,899");
  assert.equal(new Set(ids).size, 100, "page nineteen has no duplicates");
  assert.equal(await page.evaluate(() => window.__AUTHOR_DIRECTORY_CALLS__()), 18,
    "page nineteen fetches only its own source-page range");
  await page.mouse.move(4, 4);
  await page.screenshot({ path: fileURLToPath(new URL("author-page-19.png", output)), animations: "disabled" });

  await pager.locator(".pager-capsule__input").click();
  await pager.locator(".pager-capsule__input").fill("20");
  await pager.locator(".pager-capsule__input").press("Enter");
  await page.waitForFunction(() => document.querySelector("[data-pager]")?.getAttribute("data-page") === "20");
  await authorsPage.locator('[data-author-id="2000"]').waitFor({ timeout: 10000 });
  assert.equal(await page.evaluate(() => window.__AUTHOR_DIRECTORY_CALLS__()), 26,
    "the next page reuses the shared source page at the boundary");

  console.log("PASS: author-directory-jump (6 checks)");
} finally {
  await browser?.close();
  await vite?.close();
}
