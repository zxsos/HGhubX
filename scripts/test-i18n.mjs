#!/usr/bin/env node
// Real Settings + App downloadable i18n pack regression in Chromium (mocked Tauri IPC, no upstream network):
//   1. Default locale is zh-CN (ignores navigator.language); fresh install starts with built-in zh-CN only.
//   2. Expanding General Settings lazily fetches official packs; downloading 繁體中文 / English updates UI
//      immediately, updates <html lang>, persists hghubx_locale & installed packs, and survives reload.
//   3. Removing an active pack switches cleanly back to built-in 简体中文; switching installed packs works offline.
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let executablePath = process.env.BROWSER_EXECUTABLE;
if (!executablePath) {
  for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (await access(candidate).then(() => true, () => false)) { executablePath = candidate; break; }
  }
}

let vite, browser;
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false, hmr: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce" });
  const external = [];
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  await context.addInitScript(installFixture, { theme: "dark", titles: ["示例剧一"] });
  await context.addInitScript(() => {
    localStorage.setItem("hghubx_usage_agreement", JSON.stringify({
      version: "2026-11-15-v1", accepted: true, acceptedAt: "2026-11-15T00:00:00.000Z",
    }));
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ ??= { unregisterListener() {} };
  });

  const page = await context.newPage();
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator(".hg-launch").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});

  // 1. Default locale is zh-CN
  await page.getByRole("button", { name: "设置", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.lang), "zh-CN");
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), null);

  // Switch languages within the same General section across reloads.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
  const generalBtn = page.locator("#settings-title-general");
  if ((await generalBtn.getAttribute("aria-expanded")) !== "true") await generalBtn.click();

  // 2. Download & switch to 繁體中文 (starts as downloadable, becomes installed + active)
  const zhTwBtn = page.locator('[data-locale="zh-TW"]');
  await zhTwBtn.waitFor();
  assert.equal(await zhTwBtn.getAttribute("data-locale-state"), "downloadable");
  await zhTwBtn.click();
  await page.waitForFunction(() => document.documentElement.lang === "zh-Hant");
  await page.getByRole("heading", { name: "設定", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), "zh-TW");
  await page.locator('[data-locale="zh-TW"][data-locale-state="installed"]').waitFor();

  // Reload and verify 繁體中文 persists from installed pack
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".hg-launch").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  await page.waitForFunction(() => document.documentElement.lang === "zh-Hant");
  await page.getByRole("button", { name: "設定", exact: true }).click();
  await page.getByRole("heading", { name: "設定", exact: true }).waitFor();
  if ((await generalBtn.getAttribute("aria-expanded")) !== "true") await generalBtn.click();

  // 3. Download & switch to English
  const enBtn = page.locator('[data-locale="en"]');
  await enBtn.waitFor();
  assert.equal(await enBtn.getAttribute("data-locale-state"), "downloadable");
  await enBtn.click();
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), "en");

  // Reload and verify English persists
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".hg-launch").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  await page.waitForFunction(() => document.documentElement.lang === "en");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  if ((await generalBtn.getAttribute("aria-expanded")) !== "true") await generalBtn.click();

  // 4. Built-in zh-CN cannot be removed; removing active English pack switches back to zh-CN
  assert.equal(await page.locator('[data-locale-remove="zh-CN"]').count(), 0);
  await page.locator('[data-locale-remove="en"]').click();
  await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
  await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), "zh-CN");

  // 5. Already-installed zh-TW switches directly and back to zh-CN
  await page.locator('[data-locale="zh-TW"][data-locale-state="installed"]').click();
  await page.waitForFunction(() => document.documentElement.lang === "zh-Hant");
  await page.locator('[data-locale="zh-CN"]').click();
  await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
  await page.getByRole("heading", { name: "设置", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("hghubx_locale")), "zh-CN");
  assert.equal(external.length, 0, `Unexpected external requests: ${external.join(", ")}`);

  console.log("PASS: i18n defaults to zh-CN, downloads/switches/removes official packs in Settings, and persists across reload");
  await context.close();
} finally {
  if (browser) await browser.close();
  if (vite) await vite.close();
}
