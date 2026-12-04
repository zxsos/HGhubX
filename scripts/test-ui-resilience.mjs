import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

// Permanent 1-to-1 regression for Milestone 3 UI/UX & state resilience contracts:
//   1. ScrollEdgeButtons :focus-visible / :hover legacy WebView SyntaxError guard.
//   2. PostsPage category fetch error vs real empty + retry (Invariant #1).
//   3. SourceQuickSwitcher error vs empty + retry + radiogroup arrow/Home/End focus (Invariant #1 + A11y).
//   4. TvQrSyncModal scan portal focus trap, sibling inertness, focus restore, and triggerTapFocus isolation.
//   5. PlaybackWheelSettings lostpointercapture cancels drag (does not commit) + window fallback when setPointerCapture throws.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let vite;
let browser;

async function findBrowser() {
  if (process.env.BROWSER_EXECUTABLE) return process.env.BROWSER_EXECUTABLE;
  for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/local/bin/chromium"]) {
    if (await access(candidate).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath: await findBrowser() });

  const page = await browser.newPage({
    viewport: { width: 1024, height: 800 },
  });
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    return route.abort();
  });

  await page.addInitScript(installFixture, { theme: "dark", titles: ["示例一", "示例二"] });
  await page.addInitScript(() => {
    const state = {
      postCategoriesMode: "error",
      sourceStateMode: "error",
      initialSourceNull: true,
    };
    window.__UI_RESILIENCE__ = state;

    const makeSource = (id, name, active) => ({
      id,
      name,
      version: "1.0.0",
      description: name,
      author: "Fixture",
      apiVersion: "1",
      runtimeKind: "quickjs",
      origins: ["https://fixture.invalid"],
      capabilities: {
        home: true,
        search: true,
        catalog: { categories: true, tags: true, rankings: true, authors: true },
        detail: { episodes: true, related: true, comments: true },
        playback: { hls: true, mp4: true, subtitles: true },
        posts: true,
        account: true,
        lines: true,
      },
      updateUrls: [],
      signature: { status: "unsigned", keyId: "", fingerprint: "" },
      installedAt: 0,
      active,
    });

    const originalInvoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
      if (command === "api_post_categories") {
        if (state.postCategoriesMode === "error") throw new Error("分类服务暂不可用");
        if (state.postCategoriesMode === "empty") return { items: [] };
        return { items: [{ id: 1, intro: "", name: "精选帖子", route: "picked", sort: 1 }] };
      }
      if (command === "api_post_category") {
        return {
          items: [{ id: 501, title: "分类重试后帖子", cover: "", tags: ["都市"], hot: 1200, like_count: 10, collect_count: 5, comment_count: 2 }],
          pagination: { page: 1, pages: 1, size: 20, total: 1 },
        };
      }
      if (command === "source_state") {
        if (state.sourceStateMode === "error") throw new Error("无法读取源配置");
        return {
          activeSourceId: "src-a",
          allowUntrusted: true,
          sources: [
            makeSource("src-a", "源一", true),
            makeSource("src-b", "源二", false),
            makeSource("src-c", "源三", false),
          ],
        };
      }
      if (command === "tv_peer_list" || command === "tv_peer_discover") return [];
      if (command === "line_state") return { base: "https://fixture.invalid", candidates: [] };
      return originalInvoke(command, args);
    };

    // Mock getUserMedia with a live canvas stream so TvQrSyncModal reaches cameraState="ready".
    const fakeStream = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#111";
        ctx.fillRect(0, 0, 64, 64);
      }
      return canvas.captureStream(5);
    };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => fakeStream(),
        enumerateDevices: async () => [],
      },
    });
  });

  await page.goto(`${origin}tests/ui-resilience.html`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="scroll-target"]');

  // 1. ScrollEdgeButtons :focus-visible / :hover SyntaxError guard
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="scroll-target"]');
    el.scrollTop = 450;
    el.dispatchEvent(new Event("scroll"));
  });
  await page.waitForSelector('[data-scroll-edge="top"]');
  await page.evaluate(() => {
    const origMatches = Element.prototype.matches;
    Element.prototype.matches = function patchedMatches(selector) {
      if (typeof selector === "string" && (selector.includes(":focus-visible") || selector.includes(":hover"))) {
        throw new DOMException(`Unsupported selector: ${selector}`, "SyntaxError");
      }
      return origMatches.call(this, selector);
    };
    window.__ORIG_MATCHES__ = origMatches;
    const controls = document.querySelector("[data-scroll-edge-controls]");
    controls.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse", bubbles: true }));
    const topBtn = document.querySelector('[data-scroll-edge="top"]');
    topBtn.focus();
    const el = document.querySelector('[data-testid="scroll-target"]');
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
  });
  await page.waitForTimeout(80);
  await page.evaluate(() => {
    if (window.__ORIG_MATCHES__) Element.prototype.matches = window.__ORIG_MATCHES__;
  });
  assert.deepEqual(pageErrors, [], `ScrollEdgeButtons must guard :focus-visible/:hover throws: ${pageErrors.join("; ")}`);

  // 2. PostsPage category error vs empty + retry
  await page.click('[data-testid="scene-posts"]');
  await page.getByText("帖子分类加载失败", { exact: true }).waitFor({ timeout: 5000 });
  await page.getByText("分类服务暂不可用", { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await page.getByText("暂无帖子分类", { exact: true }).count(), 0, "category error must not show empty text");

  await page.evaluate(() => { window.__UI_RESILIENCE__.postCategoriesMode = "ok"; });
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await page.getByText("分类重试后帖子", { exact: true }).waitFor({ timeout: 5000 });

  await page.evaluate(() => { window.__UI_RESILIENCE__.postCategoriesMode = "empty"; });
  await page.click('[data-testid="scene-posts"]');
  await page.getByText("暂无帖子分类", { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await page.getByText("帖子分类加载失败", { exact: true }).count(), 0, "real empty categories must not show error");

  // 3. SourceQuickSwitcher error vs empty + retry + arrow-key focus
  await page.click('[data-testid="scene-switcher"]');
  await page.locator('[data-source-quick-switcher] [role="alert"]').waitFor({ timeout: 5000 });
  const alertText = await page.locator('[data-source-quick-switcher] [role="alert"]').textContent();
  assert.ok(alertText?.includes("无法读取源配置"), `expected source error alert, got: ${alertText}`);
  assert.equal(await page.locator('[data-source-quick-switcher]').getByText("暂无视频源", { exact: true }).count(), 0, "source load error must not render empty text");

  await page.evaluate(() => { window.__UI_RESILIENCE__.sourceStateMode = "ok"; });
  await page.locator('[data-source-quick-switcher]').getByRole("button", { name: "重试", exact: true }).click();
  await page.locator('[data-source-quick-switcher] [role="radiogroup"] [role="radio"]').first().waitFor({ timeout: 5000 });
  assert.equal(await page.locator('[data-source-quick-switcher] [role="radio"]').count(), 3);

  await page.locator('[data-source-switch-id="src-a"]').focus();
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-source-switch-id")), "src-b");
  await page.keyboard.press("End");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-source-switch-id")), "src-c");
  await page.keyboard.press("ArrowUp");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-source-switch-id")), "src-b");
  await page.keyboard.press("Home");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-source-switch-id")), "src-a");
  await page.keyboard.press("Escape");
  await page.locator('[data-source-quick-switcher]').waitFor({ state: "detached", timeout: 5000 });

  // 4. TvQrSyncModal scan focus trap + triggerTapFocus isolation
  await page.click('[data-testid="scene-qr"]');
  await page.locator('[data-testid="outside-trigger"]').focus();
  await page.locator('[data-testid="outside-trigger"]').click();
  const scanDialog = page.locator('[role="dialog"][aria-label="扫一扫"]');
  await scanDialog.waitFor({ timeout: 5000 });

  const trapState = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"][aria-label="扫一扫"]');
    const shell = document.querySelector('[data-testid="resilience-shell"]');
    return {
      shellInert: Boolean(shell?.inert),
      focusInside: Boolean(dialog && dialog.contains(document.activeElement)),
    };
  });
  assert.equal(trapState.shellInert, true, "scan portal must inert background shell");
  assert.equal(trapState.focusInside, true, "scan portal must move initial focus inside dialog");

  for (let i = 0; i < 8; i += 1) {
    await page.keyboard.press("Tab");
    const inside = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="扫一扫"]');
      return Boolean(dialog && dialog.contains(document.activeElement));
    });
    assert.equal(inside, true, `Tab step ${i + 1} escaped scan focus trap`);
  }

  // Wait for mocked camera stream to become ready so triggerTapFocus is active.
  await page.waitForFunction(() => {
    const video = document.querySelector(".tv-sync-camera video");
    return Boolean(video && video.classList.contains("opacity-100"));
  }, null, { timeout: 5000 });

  // Clicking an interactive button inside center viewport must NOT trigger tap-focus pulse; clicking backdrop DOES.
  const tapFocusIsolation = await page.evaluate(async () => {
    const dialog = document.querySelector('[role="dialog"][aria-label="扫一扫"]');
    const center = dialog.querySelector(".flex-1");
    const probeBtn = document.createElement("button");
    probeBtn.type = "button";
    probeBtn.textContent = "probe";
    center.appendChild(probeBtn);
    probeBtn.click();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const afterButtonClick = Boolean(center.querySelector(".animate-ping"));
    probeBtn.remove();
    const rect = center.getBoundingClientRect();
    center.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: rect.left + 40, clientY: rect.top + 40 }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const afterCenterClick = Boolean(center.querySelector(".animate-ping"));
    return { afterButtonClick, afterCenterClick };
  });
  assert.equal(tapFocusIsolation.afterButtonClick, false, "interactive child click must not bleed into triggerTapFocus");
  assert.equal(tapFocusIsolation.afterCenterClick, true, "non-interactive center tap should trigger focus pulse");

  await page.keyboard.press("Escape");
  await scanDialog.waitFor({ state: "detached", timeout: 5000 });
  const restoredState = await page.evaluate(() => ({
    shellInert: Boolean(document.querySelector('[data-testid="resilience-shell"]')?.inert),
    activeTestId: document.activeElement?.getAttribute("data-testid") ?? null,
  }));
  assert.equal(restoredState.shellInert, false, "closing scan portal must un-inert background shell");
  assert.equal(restoredState.activeTestId, "outside-trigger", "closing scan portal must restore focus to trigger");

  // 5. PlaybackWheelSettings lostpointercapture cancel + window fallback when setPointerCapture throws
  await page.click('[data-testid="scene-wheel"]');
  await page.getByRole("button", { name: /自定义播放轮盘/ }).click();
  await page.locator(".ios-wheel-settings-boundary").waitFor({ timeout: 5000 });

  const readAngle = () => page.locator(".ios-wheel-settings-fields .ios-settings-slider-heading span").first().textContent();
  const initialAngle = await readAngle();

  const lostCaptureResult = await page.evaluate(async () => {
    const dial = document.querySelector(".ios-wheel-settings-dial");
    const boundary = document.querySelector(".ios-wheel-settings-boundary");
    const dialRect = dial.getBoundingClientRect();
    const cx = dialRect.left + dialRect.width / 2;
    const cy = dialRect.top + dialRect.height / 2;
    const bRect = boundary.getBoundingClientRect();
    const bx = bRect.left + bRect.width / 2;
    const by = bRect.top + bRect.height / 2;
    const radius = Math.hypot(bx - cx, by - cy) || 60;
    const startRad = Math.atan2(bx - cx, cy - by);
    const movedRad = startRad + (32 * Math.PI) / 180;
    const mx = cx + radius * Math.sin(movedRad);
    const my = cy - radius * Math.cos(movedRad);

    boundary.setPointerCapture = () => {};
    boundary.releasePointerCapture = () => {};
    boundary.hasPointerCapture = () => true;

    boundary.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 7, isPrimary: true, button: 0, clientX: bx, clientY: by, bubbles: true }));
    boundary.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, isPrimary: true, button: 0, clientX: mx, clientY: my, bubbles: true }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const duringDrag = document.querySelector(".ios-wheel-settings-fields .ios-settings-slider-heading span")?.textContent;
    boundary.dispatchEvent(new PointerEvent("lostpointercapture", { pointerId: 7, bubbles: true }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const afterLost = document.querySelector(".ios-wheel-settings-fields .ios-settings-slider-heading span")?.textContent;
    return { duringDrag, afterLost };
  });
  assert.notEqual(lostCaptureResult.duringDrag, initialAngle, "boundary drag should update preview angle");
  assert.equal(lostCaptureResult.afterLost, initialAngle, "lostpointercapture must cancel drag instead of committing");

  // Window pointer fallback when setPointerCapture throws
  const fallbackResult = await page.evaluate(async () => {
    const dial = document.querySelector(".ios-wheel-settings-dial");
    const boundary = document.querySelector(".ios-wheel-settings-boundary");
    const dialRect = dial.getBoundingClientRect();
    const cx = dialRect.left + dialRect.width / 2;
    const cy = dialRect.top + dialRect.height / 2;
    const bRect = boundary.getBoundingClientRect();
    const bx = bRect.left + bRect.width / 2;
    const by = bRect.top + bRect.height / 2;
    const radius = Math.hypot(bx - cx, by - cy) || 60;
    const startRad = Math.atan2(bx - cx, cy - by);
    const movedRad = startRad + (30 * Math.PI) / 180;
    const mx = cx + radius * Math.sin(movedRad);
    const my = cy - radius * Math.cos(movedRad);

    boundary.setPointerCapture = () => { throw new DOMException("unsupported", "NotSupportedError"); };
    boundary.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 9, isPrimary: true, button: 0, clientX: bx, clientY: by, bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 9, isPrimary: true, button: 0, clientX: mx, clientY: my, bubbles: true }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const duringFallback = document.querySelector(".ios-wheel-settings-fields .ios-settings-slider-heading span")?.textContent;
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 9, isPrimary: true, button: 0, clientX: mx, clientY: my, bubbles: true }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const afterCommit = document.querySelector(".ios-wheel-settings-fields .ios-settings-slider-heading span")?.textContent;
    return { duringFallback, afterCommit };
  });
  assert.notEqual(fallbackResult.duringFallback, initialAngle, "window pointer fallback should move boundary when setPointerCapture throws");
  assert.equal(fallbackResult.afterCommit, fallbackResult.duringFallback, "window pointerup should commit fallback drag");

  assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`);
  console.log("ui-resilience: ok (5/5 contracts passed)");
} finally {
  await browser?.close();
  await vite?.close();
}
