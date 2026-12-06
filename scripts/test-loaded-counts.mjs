import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = new URL("../test-results/loaded-counts/", import.meta.url);
await mkdir(output, { recursive: true });
const report = {
  environment: "Real UserPage and TagPage in Chromium with mocked Tauri IPC",
  checks: [],
  errors: [],
};
const titles = Array.from({ length: 20 }, (_, index) => `作品${index + 1}`);
const metrics = titles.map((_, index) => ({ hot: 3000 + index, like_count: 10 + index, collect_count: 200 + index, score: 6 + (index % 4) }));
let vite, browser;

try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false, hmr: false }, optimizeDeps: { entries: ["tests/user-metric-sort.html", "tests/tag-metric-sort.html"] } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  let executablePath = process.env.BROWSER_EXECUTABLE;
  if (!executablePath) {
    for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
      if (await import("node:fs/promises").then(({ access }) => access(candidate).then(() => true, () => false))) { executablePath = candidate; break; }
    }
  }
  browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    isMobile: true,
    hasTouch: true,
  });
  await context.addInitScript(installFixture, { theme: "dark", titles, metrics });
  await context.addInitScript(() => {
    const internals = window.__TAURI_INTERNALS__;
    const baseInvoke = internals.invoke;
    internals.invoke = async (command, args = {}) => {
      const result = await baseInvoke(command, args);
      if ((command === "api_user_videos" || command === "api_tag_videos") && args.size !== 100 && args.page === 1) {
        return { ...result, pagination: { page: 1, pages: 1600, size: 20, total: 32000 } };
      }
      return result;
    };
  });
  const page = await context.newPage();
  page.on("pageerror", error => report.errors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(origin).origin) return route.continue();
    return route.abort();
  });

  await page.goto(new URL("/tests/user-metric-sort.html", origin).href, { waitUntil: "networkidle" });
  const userCount = page.locator("[data-user-loaded-count]");
  await userCount.waitFor();
  await page.waitForFunction(() => document.querySelector("[data-user-loaded-count]")?.textContent?.includes("已加载 20 部"));
  assert.equal((await userCount.innerText()).trim(), "已加载 20 部");
  assert.doesNotMatch(await userCount.innerText(), /32000/);
  await page.screenshot({ path: fileURLToPath(new URL("user-page.png", output)), animations: "disabled" });
  report.checks.push("author page header shows loaded works only");

  await page.goto(new URL("/tests/tag-metric-sort.html?tag=悬疑", origin).href, { waitUntil: "networkidle" });
  const tagCount = page.locator("[data-tag-loaded-count]");
  await tagCount.waitFor();
  await page.waitForFunction(() => document.querySelector("[data-tag-loaded-count]")?.textContent?.includes("已加载 20 部"));
  assert.equal((await tagCount.innerText()).trim(), "已加载 20 部");
  assert.doesNotMatch(await tagCount.innerText(), /32000/);
  await page.screenshot({ path: fileURLToPath(new URL("tag-page.png", output)), animations: "disabled" });
  report.checks.push("tag page header shows loaded videos only");
} catch (error) {
  report.errors.push(error instanceof Error ? error.stack || error.message : String(error));
} finally {
  await browser?.close();
  await vite?.close();
}
console.log(JSON.stringify(report, null, 2));
if (report.errors.length) process.exitCode = 1;
