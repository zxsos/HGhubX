import assert from "node:assert/strict";
import { access, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = new URL("../test-results/tag-directory-paging/", import.meta.url);
await mkdir(output, { recursive: true });

const makeTags = (start, count, prefix) => Array.from({ length: count }, (_, index) => ({
  id: start + index,
  name: `${prefix}${String(start + index).padStart(3, "0")}`,
  slug: `${prefix}-${start + index}`,
  video_count: 1,
}));
const tagGroups = [
  { name: "题材", tags: makeTags(1, 130, "标签") },
  { name: "人物", tags: makeTags(131, 130, "标签") },
];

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
  await context.addInitScript(installFixture, { theme: "dark", titles: ["示例视频"], tagGroups });
  const page = await context.newPage();
  page.on("pageerror", error => { throw error; });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(origin).origin) return route.continue();
    return route.abort();
  });

  await page.goto(new URL("/tests/tag-pins.html", origin).href, { waitUntil: "networkidle" });
  const header = page.locator("[data-tag-directory-header]");
  await header.waitFor({ timeout: 10000 });
  const chips = page.locator("[data-tag-name]");
  const pager = page.locator("[data-pager]");
  assert.equal(await pager.getAttribute("data-page"), "1", "tag directory starts on page one");
  assert.equal(await pager.getAttribute("data-pages"), "3", "tag directory has three pages for 260 tags");
  assert.equal(await chips.count(), 100, "tag page one stops at one hundred tags");
  assert.equal(await page.getByText("全部标签", { exact: true }).count(), 1, "the directory has an all-tags heading");
  assert.equal(await page.locator("[data-tag-total]").innerText(), "260 个", "the header keeps the full tag count");

  const firstPageNames = await chips.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-tag-name")));
  assert.equal(firstPageNames[0], "标签001", "page one starts with the first tag");
  assert.equal(firstPageNames[99], "标签100", "page one ends with the hundredth tag");
  assert.equal(new Set(firstPageNames).size, 100, "page one has no duplicate tags");
  await page.mouse.move(4, 4);
  await page.screenshot({ path: fileURLToPath(new URL("tag-page-1.png", output)), animations: "disabled" });

  await pager.getByRole("button", { name: "下一页" }).click();
  await page.waitForFunction(() => document.querySelector("[data-pager]")?.getAttribute("data-page") === "2");
  await page.locator('[data-tag-name="标签101"]').waitFor({ timeout: 5000 });
  assert.equal(await chips.count(), 100, "tag page two also stops at one hundred tags");
  const secondPageNames = await chips.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-tag-name")));
  assert.equal(secondPageNames[0], "标签101", "page two starts on the hundred-and-first tag");
  assert.equal(secondPageNames[29], "标签130", "the original group continues to its last tag on page two");
  assert.equal(secondPageNames[30], "标签131", "the next group starts on the same page");
  assert.equal(new Set(secondPageNames).size, 100, "page two has no duplicate tags");
  assert.equal(await page.getByRole("heading", { name: "人物", exact: true }).count(), 1, "the second group header is preserved");
  await page.mouse.move(4, 4);
  await page.screenshot({ path: fileURLToPath(new URL("tag-page-2.png", output)), animations: "disabled" });

  await pager.locator(".pager-capsule__input").click();
  await pager.locator(".pager-capsule__input").fill("3");
  await pager.locator(".pager-capsule__input").press("Enter");
  await page.waitForFunction(() => document.querySelector("[data-pager]")?.getAttribute("data-page") === "3");
  await page.locator('[data-tag-name="标签260"]').waitFor({ timeout: 5000 });
  assert.equal(await chips.count(), 60, "the last tag page keeps the remaining sixty tags");
  assert.equal(await pager.getByRole("button", { name: "下一页" }).isDisabled(), true, "next is disabled on the last tag page");
  await page.mouse.move(4, 4);
  await page.screenshot({ path: fileURLToPath(new URL("tag-page-3.png", output)), animations: "disabled" });

  console.log("PASS: tag-directory-paging (16 checks)");
} finally {
  await browser?.close();
  await vite?.close();
}
