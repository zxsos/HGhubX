import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { allocLoopbackPort } from "./fixtures/vite-port.mjs";
import { chromium } from "playwright-core";
import { installFixture } from "./fixtures/app-ui.mjs";

// Permanent regression for playback wheel contracts (approved under AGENTS.md Invariant 11):
//   1. Boundary water-filling (<= 180° for >=3 sectors, [24°, 336°] for 2 sectors) and proportional setWheelSlotAction.
//   2. Edge clamping, TabBar/safe-area/rotated-fullscreen layout, pill flipping/clamping, and tight-edge continuous rate/seek.
//   3. Muted-startup gradual volume ramp from 0% with saturation re-anchor and cancel rollback.
//   4. PlaybackWheelSettings zero mount writes and keyboard-accessible bound sectors + labelled SourceSelect.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "test-results", "playback-wheel", new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(output, { recursive: true });
const report = {
  environment: "Real PlaybackWheel model, usePlaybackWheelGesture, PlaybackWheelOverlay, PlaybackWheelSettings in Chromium; mocked Tauri IPC",
  passed: [],
  external: [],
};
let vite;
let browser;
let page;

const nextFrame = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));

try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: await allocLoopbackPort(), strictPort: false } });
  await vite.listen();
  const origin = vite.resolvedUrls.local[0];
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE || undefined });
  page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    if (new URL(route.request().url()).origin === new URL(origin).origin) return route.continue();
    report.external.push(route.request().url());
    return route.abort();
  });
  await page.addInitScript(installFixture, { theme: "dark", titles: ["示例一"] });
  await page.addInitScript(() => {
    window.__wheelStorageWrites = [];
    const origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function patchedSetItem(key, value) {
      if (this === window.localStorage) window.__wheelStorageWrites.push(String(key));
      return origSetItem.call(this, key, value);
    };
  });

  await page.goto(`${origin}tests/playback-wheel.html`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.wheelProbe));

  // ---- Contract 1: Boundary math & proportional setWheelSlotAction ----
  const mathCheck = await page.evaluate(() => {
    const m = window.wheelProbe.model;
    // >= 3 sectors water-filling: shrinking/expanding must never push any sector > 180° or < 24°.
    const three = m.DEFAULT_WHEEL_SLOTS.map((slot, i) => ({
      action: i === 0 ? "volume" : i === 2 ? "seek" : i === 7 ? "rate" : null,
      weight: 1,
    }));
    const resizedThree = m.resizeWheelBoundary(three, 0, -240);
    const threeSectors = m.wheelSectors(resizedThree);
    const threeSum = threeSectors.reduce((acc, s) => acc + s.angle, 0);
    const threeMax = Math.max(...threeSectors.map(s => s.angle));
    const threeMin = Math.min(...threeSectors.map(s => s.angle));

    // 2 sectors: symmetric [24°, 336°] range without clamping at 180°.
    const two = m.DEFAULT_WHEEL_SLOTS.map((_, i) => ({
      action: i === 0 ? "volume" : i === 4 ? "seek" : null,
      weight: 1,
    }));
    const twoStart = m.wheelSectors(two);
    const twoBounds = m.wheelBoundaryBounds(twoStart, 0);
    const twoExpanded = m.wheelSectors(m.resizeWheelBoundary(two, 0, 140));
    const twoWideAngle = twoExpanded.find(s => s.index === 0)?.angle ?? 0;

    // setWheelSlotAction: adding into an empty slot after custom resize gets fair share (not squeezed to 24°),
    // and clearing absorbs degrees cleanly within 180° cap.
    const fourCustom = m.resizeWheelBoundary(
      m.DEFAULT_WHEEL_SLOTS.map((_, i) => ({
        action: i === 0 ? "volume" : i === 2 ? "seek" : i === 4 ? "mute" : i === 7 ? "rate" : null,
        weight: 1,
      })),
      0,
      70,
    );
    const added = m.setWheelSlotAction(fourCustom, 6, "fullscreen");
    const addedSectors = m.wheelSectors(added);
    const newSlotAngle = addedSectors.find(s => s.index === 6)?.angle ?? 0;
    const cleared = m.setWheelSlotAction(added, 2, null);
    const clearedSectors = m.wheelSectors(cleared);
    const clearedMax = Math.max(...clearedSectors.map(s => s.angle));

    return {
      threeSum,
      threeMax,
      threeMin,
      twoSpan: twoBounds ? twoBounds.max - twoBounds.min : 0,
      twoWideAngle,
      newSlotAngle,
      clearedSum: clearedSectors.reduce((acc, s) => acc + s.angle, 0),
      clearedMax,
    };
  });
  assert.ok(Math.abs(mathCheck.threeSum - 360) < 0.01, `3-sector sum must stay 360: ${mathCheck.threeSum}`);
  assert.ok(mathCheck.threeMax <= 180.01, `3-sector neighbor must not exceed 180°: ${mathCheck.threeMax}`);
  assert.ok(mathCheck.threeMin >= 23.99, `3-sector min must stay >= 24°: ${mathCheck.threeMin}`);
  assert.ok(mathCheck.twoSpan >= 310, `2-sector boundary span should cover [24°, 336°]: ${mathCheck.twoSpan}`);
  assert.ok(mathCheck.twoWideAngle > 220 && mathCheck.twoWideAngle <= 336.01, `2-sector wide angle expected >220°: ${mathCheck.twoWideAngle}`);
  assert.ok(mathCheck.newSlotAngle >= 60, `added slot should get fair share (>=60°), got ${mathCheck.newSlotAngle}`);
  assert.ok(Math.abs(mathCheck.clearedSum - 360) < 0.01 && mathCheck.clearedMax <= 180.01, `cleared layout invalid: ${JSON.stringify(mathCheck)}`);
  report.passed.push("boundary-math-and-proportional-slot-editing");

  // ---- Contract 2: Adaptive shrink/semicircle/dual-ring corner fan, clamp fallback, TabBar/safe-area/rotated-fullscreen ----
  // 2a. Moderate near-edge (x=104): adaptive full circle shrinks smoothly centered on finger (zero visual shift).
  const midEdgeShrink = await page.evaluate(async () => {
    window.wheelProbe.setConfig({
      width: 390,
      height: 844,
      rotated: false,
      bottomInset: 78,
      safe: { top: 44, right: 0, bottom: 24, left: 0 },
      wheelSize: 240,
      edgeMode: "adaptive",
    });
    window.wheelProbe.setVideo({ duration: 120, currentTime: 30, volume: 0.72, muted: false, playbackRate: 1 });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.wheelProbe.start(104, 420);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const st = window.wheelProbe.getState();
    window.wheelProbe.finish(false);
    return {
      shape: st.display?.layout.shape ?? null,
      centerX: st.display?.dialCenter.x ?? -1,
      wheelSize: st.display?.wheelSize ?? -1,
      boxLeft: st.display?.layout.box.left ?? -1,
    };
  });
  assert.equal(midEdgeShrink.shape, "full", `moderate edge should keep full circle: ${JSON.stringify(midEdgeShrink)}`);
  assert.equal(midEdgeShrink.centerX, 104, `moderate edge full circle must stay centered on finger: ${JSON.stringify(midEdgeShrink)}`);
  assert.ok(midEdgeShrink.wheelSize >= 172 && midEdgeShrink.wheelSize < 240 && midEdgeShrink.boxLeft >= 7.5,
    `moderate edge should shrink smoothly inside safe margin: ${JSON.stringify(midEdgeShrink)}`);

  // 2b. Left edge (x=18): opens inward as 180° semicircle centered on finger; horizontal rate drag changes temporary
  // speed without locking on release, grazing across the 36% line horizontally does not false-arm, and swiping up locks.
  const leftEdge = await page.evaluate(async () => {
    window.wheelProbe.setVideo({ duration: 120, currentTime: 30, volume: 0.72, muted: false, playbackRate: 1 });
    window.wheelProbe.start(18, 420);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const st0 = window.wheelProbe.getState();
    const dialRect = document.querySelector(".playback-wheel-dial").getBoundingClientRect();
    const rateSector = st0.display.layout.sectors.find(s => s.action === "rate");
    const midDeg = rateSector.start + rateSector.angle / 2;
    const rad = midDeg * Math.PI / 180;
    const latchDist = st0.display.layout.latchRadius + 8;
    const lx = 18 + latchDist * Math.sin(rad);
    const ly = 420 - latchDist * Math.cos(rad);
    window.wheelProbe.move(lx, ly);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.wheelProbe.move(lx + 75, ly);
    window.wheelProbe.move(lx + 140, ly);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const mid = window.wheelProbe.getState();
    window.wheelProbe.finish(true, lx + 140, ly);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const endNoSwipeUp = window.wheelProbe.getState();

    // Horizontal drag grazing across the 36% upper boundary (y=304) must NOT false-arm lock.
    window.wheelProbe.setVideo({ duration: 120, currentTime: 30, volume: 0.72, muted: false, playbackRate: 1 });
    window.wheelProbe.start(195, 344);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    // Drag up-left into rate sector (~315°), landing just below 304px (y~309), then slide horizontally grazing y=300.
    window.wheelProbe.move(160, 309);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.wheelProbe.move(260, 300);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const grazeState = window.wheelProbe.getState();
    // Deliberate straight upward swipe into upper zone arms & locks rate on release.
    window.wheelProbe.move(260, 210);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const armedState = window.wheelProbe.getState();
    window.wheelProbe.finish(true, 260, 210);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const lockedEnd = window.wheelProbe.getState();

    return {
      shape: st0.display.layout.shape,
      edge: st0.display.layout.edge,
      centerX: st0.display.dialCenter.x,
      dialLeft: dialRect.left,
      dialRight: dialRect.right,
      midRate: mid.tempRate,
      midArmed: mid.display?.speedCue?.armed ?? null,
      endRateNoSwipeUp: endNoSwipeUp.effectiveRate,
      lockedNoSwipeUp: endNoSwipeUp.lockedRate,
      grazeArmed: grazeState.display?.speedCue?.armed ?? null,
      grazeRate: grazeState.tempRate,
      armedBeforeRelease: armedState.display?.speedCue?.armed ?? null,
      lockedRateAfterSwipeUp: lockedEnd.lockedRate,
    };
  });
  assert.equal(leftEdge.shape, "edge", `left edge must open as edge semicircle: ${JSON.stringify(leftEdge)}`);
  assert.equal(leftEdge.edge, "left", `left edge side mismatch: ${JSON.stringify(leftEdge)}`);
  assert.equal(leftEdge.centerX, 18, `left edge semicircle must center on finger: ${JSON.stringify(leftEdge)}`);
  assert.ok(leftEdge.dialLeft >= 7, `left-edge dial clipped off left edge: ${leftEdge.dialLeft}`);
  assert.ok((leftEdge.midRate ?? 1) > 1 && leftEdge.midArmed === false, `horizontal rate drag must preview speed without arming: ${JSON.stringify(leftEdge)}`);
  assert.equal(leftEdge.endRateNoSwipeUp, 1, `releasing rate without swiping up must not lock/persist speed: ${JSON.stringify(leftEdge)}`);
  assert.equal(leftEdge.lockedNoSwipeUp, null, `releasing rate without swiping up must not lockRate: ${JSON.stringify(leftEdge)}`);
  assert.ok((leftEdge.grazeRate ?? 1) > 1 && leftEdge.grazeArmed === false, `horizontal drag grazing 36% boundary must not false-arm: ${JSON.stringify(leftEdge)}`);
  assert.equal(leftEdge.armedBeforeRelease, true, `deliberate upward swipe must arm rate lock: ${JSON.stringify(leftEdge)}`);
  assert.ok((leftEdge.lockedRateAfterSwipeUp ?? 0) > 1, `releasing after upward swipe must lock selected rate: ${JSON.stringify(leftEdge)}`);

  // 2c. Right edge (x=376): opens inward as right semicircle, seek latches inward & pill stays single-line inside stage.
  const rightEdge = await page.evaluate(async () => {
    window.wheelProbe.setVideo({ duration: 120, currentTime: 40, volume: 0.72, muted: false, playbackRate: 1 });
    window.wheelProbe.start(376, 420);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const st0 = window.wheelProbe.getState();
    const dialRect = document.querySelector(".playback-wheel-dial").getBoundingClientRect();
    const seekSector = st0.display.layout.sectors.find(s => s.action === "seek");
    const rad = (seekSector.start + seekSector.angle / 2) * Math.PI / 180;
    const latchDist = st0.display.layout.latchRadius + 8;
    const lx = 376 + latchDist * Math.sin(rad);
    const ly = 420 - latchDist * Math.cos(rad);
    window.wheelProbe.move(lx, ly);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.wheelProbe.move(lx - 80, ly);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const pill = document.querySelector(".playback-wheel-adjustment");
    const pillRect = pill ? pill.getBoundingClientRect() : null;
    const mid = window.wheelProbe.getState();
    window.wheelProbe.finish(true, lx - 80, ly);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const end = window.wheelProbe.getState();
    return {
      shape: st0.display.layout.shape,
      dialRight: dialRect.right,
      latchedAction: mid.display?.adjustment?.action ?? null,
      pillRect: pillRect ? { left: pillRect.left, right: pillRect.right, height: pillRect.height } : null,
      seekedTo: end.lastSeek,
    };
  });
  assert.equal(rightEdge.shape, "edge", `right edge must open as semicircle: ${JSON.stringify(rightEdge)}`);
  assert.ok(rightEdge.dialRight <= 383, `right-edge dial clipped off right edge: ${rightEdge.dialRight}`);
  assert.equal(rightEdge.latchedAction, "seek", `right-edge seek failed to latch: ${JSON.stringify(rightEdge)}`);
  assert.ok(rightEdge.pillRect && rightEdge.pillRect.left >= 0 && rightEdge.pillRect.right <= 390.5 && rightEdge.pillRect.height <= 46,
    `right-edge pill wrapped or overflowed: ${JSON.stringify(rightEdge.pillRect)}`);
  assert.ok(typeof rightEdge.seekedTo === "number" && rightEdge.seekedTo < 40, `right-edge seek did not commit drag: ${rightEdge.seekedTo}`);

  // 2d. Bottom-left corner (x=22, y=704): 7 actions open as dual-ring 90° fan with continuous controls on outer ring.
  const cornerFan = await page.evaluate(async () => {
    window.wheelProbe.setVideo({ duration: 120, currentTime: 40, volume: 0.72, muted: false, playbackRate: 1 });
    window.wheelProbe.start(22, 704);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const st0 = window.wheelProbe.getState();
    const dialRect = document.querySelector(".playback-wheel-dial").getBoundingClientRect();
    const outerContinuous = st0.display.layout.sectors.filter(s => s.continuous).every(s => s.ring === 1);
    const seekSector = st0.display.layout.sectors.find(s => s.action === "seek");
    const rad = (seekSector.start + seekSector.angle / 2) * Math.PI / 180;
    // Pass through inner ring first (must not latch prematurely), then cross outer latch.
    window.wheelProbe.move(22 + 56 * Math.sin(rad), 704 - 56 * Math.cos(rad));
    const innerState = window.wheelProbe.getState();
    const latchDist = st0.display.layout.latchRadius + 6;
    const lx = 22 + latchDist * Math.sin(rad);
    const ly = 704 - latchDist * Math.cos(rad);
    window.wheelProbe.move(lx, ly);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const outerState = window.wheelProbe.getState();
    window.wheelProbe.finish(false);
    return {
      shape: st0.display.layout.shape,
      corner: st0.display.layout.corner,
      dualRing: st0.display.layout.dualRing,
      outerContinuous,
      dialLeft: dialRect.left,
      dialBottom: dialRect.bottom,
      innerLatched: Boolean(innerState.display?.adjustment),
      outerLatchedAction: outerState.display?.adjustment?.action ?? null,
    };
  });
  assert.equal(cornerFan.shape, "corner", `bottom-left corner should open corner fan: ${JSON.stringify(cornerFan)}`);
  assert.equal(cornerFan.corner, "bottom-left", `corner id mismatch: ${JSON.stringify(cornerFan)}`);
  assert.equal(cornerFan.dualRing, true, `7-action corner fan should enable dual ring: ${JSON.stringify(cornerFan)}`);
  assert.equal(cornerFan.outerContinuous, true, `continuous zones must reside on outer ring: ${JSON.stringify(cornerFan)}`);
  assert.ok(cornerFan.dialLeft >= 7 && cornerFan.dialBottom <= 735, `corner fan exceeded safe box: ${JSON.stringify(cornerFan)}`);
  assert.equal(cornerFan.innerLatched, false, `passing inner ring must not prematurely latch: ${JSON.stringify(cornerFan)}`);
  assert.equal(cornerFan.outerLatchedAction, "seek", `outer ring seek failed to latch: ${JSON.stringify(cornerFan)}`);

  // 2e. Legacy clamp value always normalizes to adaptive edge semicircle (custom edge-mode toggle retired).
  const clampMode = await page.evaluate(async () => {
    window.wheelProbe.setConfig({ edgeMode: "clamp" });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.wheelProbe.start(18, 420);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const st = window.wheelProbe.getState();
    const dialRect = document.querySelector(".playback-wheel-dial").getBoundingClientRect();
    window.wheelProbe.finish(false);
    window.wheelProbe.setConfig({ edgeMode: "adaptive" });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { shape: st.display.layout.shape, dialLeft: dialRect.left };
  });
  assert.equal(clampMode.shape, "edge", `legacy clamp preference must normalize to adaptive edge semicircle: ${JSON.stringify(clampMode)}`);
  assert.ok(clampMode.dialLeft >= 7, `adaptive edge dial clipped left edge: ${JSON.stringify(clampMode)}`);

  // 2f. Top edge: pill flips below dial (data-pill-placement="below").
  const topEdge = await page.evaluate(async () => {
    window.wheelProbe.start(195, 58);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const st0 = window.wheelProbe.getState();
    const seekSector = st0.display.layout.sectors.find(s => s.action === "seek");
    const rad = (seekSector.start + seekSector.angle / 2) * Math.PI / 180;
    const d = st0.display.layout.latchRadius + 8;
    window.wheelProbe.move(195 + d * Math.sin(rad), 58 - d * Math.cos(rad));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const pill = document.querySelector(".playback-wheel-adjustment");
    const placement = pill?.getAttribute("data-pill-placement") ?? null;
    window.wheelProbe.finish(false);
    return { placement };
  });
  assert.equal(topEdge.placement, "below", `top-edge pill should flip below dial: ${JSON.stringify(topEdge)}`);

  // 2g. Bottom edge with TabBar bottomInset=78: dial bottom clears TabBar + safe bottom.
  const bottomEdge = await page.evaluate(async () => {
    window.wheelProbe.start(195, 810);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const dialRect = document.querySelector(".playback-wheel-dial").getBoundingClientRect();
    window.wheelProbe.finish(false);
    return { dialBottom: dialRect.bottom };
  });
  // Stage height 844 - safe.bottom 24 - bottomInset 78 - stage margin 8 = 734
  assert.ok(bottomEdge.dialBottom <= 735, `bottom-edge dial overlapped TabBar: ${bottomEdge.dialBottom}`);

  // 2h. Rotated fullscreen (.fs-landscape): rotated safe insets keep dial inside stage.
  const rotatedEdge = await page.evaluate(async () => {
    window.wheelProbe.setConfig({
      width: 844,
      height: 390,
      rotated: true,
      bottomInset: 0,
      safe: { top: 44, right: 0, bottom: 24, left: 0 },
    });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.wheelProbe.start(10, 195);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const st = window.wheelProbe.getState();
    window.wheelProbe.finish(false);
    return {
      safeLeft: st.display?.safeInsets.left ?? -1,
      safeRight: st.display?.safeInsets.right ?? -1,
      minX: st.display ? st.display.layout.box.left : -1,
    };
  });
  assert.equal(rotatedEdge.safeLeft, 44, `rotated left safe inset should map from portrait top (--sat): ${rotatedEdge.safeLeft}`);
  assert.equal(rotatedEdge.safeRight, 24, `rotated right safe inset should map from portrait bottom (--sab): ${rotatedEdge.safeRight}`);
  assert.ok(rotatedEdge.minX >= 51, `rotated dial violated notch safe area: ${JSON.stringify(rotatedEdge)}`);
  report.passed.push("adaptive-fan-edge-clamping-safe-area-tabbar-and-rotated-fullscreen");

  // ---- Contract 3: Muted-startup gradual volume ramp & cancel rollback ----
  const mutedVol = await page.evaluate(async () => {
    window.wheelProbe.setConfig({
      width: 390,
      height: 844,
      rotated: false,
      bottomInset: 78,
      safe: { top: 44, right: 0, bottom: 24, left: 0 },
    });
    window.wheelProbe.setVideo({ duration: 120, currentTime: 30, volume: 0.72, muted: true, playbackRate: 1 });
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.wheelProbe.start(195, 500);
    // Move upward past latch (46px) and past deadzone (18px) by ~30px -> small gradual increase from 0%, NOT jump to 0.72!
    window.wheelProbe.move(195, 446);
    window.wheelProbe.move(195, 412);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const firstStep = window.wheelProbe.getState().video;
    // Saturate to 1.0 then immediately pull down slightly: saturation re-anchor should lower volume right away.
    window.wheelProbe.move(195, 120);
    const saturated = window.wheelProbe.getState().video;
    window.wheelProbe.move(195, 160);
    const reversed = window.wheelProbe.getState().video;
    // Cancel gesture -> must restore original muted=true and volume=0.72.
    window.wheelProbe.finish(false);
    const rolledBack = window.wheelProbe.getState().video;
    return { firstStep, saturated, reversed, rolledBack };
  });
  assert.ok(!mutedVol.firstStep.muted && mutedVol.firstStep.volume > 0 && mutedVol.firstStep.volume < 0.45,
    `muted startup volume jumped instead of ramping from 0: ${JSON.stringify(mutedVol.firstStep)}`);
  assert.equal(mutedVol.saturated.volume, 1, `volume should saturate at 1: ${JSON.stringify(mutedVol.saturated)}`);
  assert.ok(mutedVol.reversed.volume < 0.95, `saturation re-anchor failed on reverse drag: ${JSON.stringify(mutedVol.reversed)}`);
  assert.equal(mutedVol.rolledBack.muted, true, "cancel must restore muted=true");
  assert.ok(Math.abs(mutedVol.rolledBack.volume - 0.72) < 0.001, `cancel must restore volume=0.72, got ${mutedVol.rolledBack.volume}`);
  report.passed.push("muted-startup-gradual-volume-and-cancel-rollback");

  // ---- Contract 4: PlaybackWheelSettings zero mount writes & keyboard accessibility ----
  await page.evaluate(() => {
    window.__wheelStorageWrites.length = 0;
    window.wheelProbe.mountSettings(true);
  });
  await nextFrame();
  await page.getByRole("button", { name: /播放轮盘/ }).waitFor({ timeout: 5000 });
  const mountWrites = await page.evaluate(() => window.__wheelStorageWrites.length);
  assert.equal(mountWrites, 0, `PlaybackWheelSettings wrote to localStorage on mount (${mountWrites} writes)`);

  await page.getByRole("button", { name: /播放轮盘/ }).click();
  await page.locator(".ios-wheel-settings-sector").first().waitFor({ timeout: 5000 });
  const a11yCheck = await page.evaluate(() => {
    const sectors = [...document.querySelectorAll("button.ios-wheel-settings-sector")];
    const hasLabels = sectors.length >= 4 && sectors.every(btn => Boolean(btn.getAttribute("aria-label")?.trim()));
    const pressedBefore = sectors.findIndex(btn => btn.getAttribute("aria-pressed") === "true");
    return { count: sectors.length, hasLabels, pressedBefore };
  });
  assert.ok(a11yCheck.hasLabels && a11yCheck.pressedBefore >= 0, `sector buttons missing accessible labels/pressed state: ${JSON.stringify(a11yCheck)}`);

  const targetSectorIdx = a11yCheck.pressedBefore === 0 ? 1 : 0;
  const targetSector = page.locator("button.ios-wheel-settings-sector").nth(targetSectorIdx);
  await targetSector.focus();
  await page.keyboard.press("Enter");
  await nextFrame();
  const afterKey = await page.evaluate((idx) => {
    const btn = document.querySelectorAll("button.ios-wheel-settings-sector")[idx];
    const pressed = btn?.getAttribute("aria-pressed") ?? null;
    const selectTrigger = document.querySelector('[aria-labelledby]');
    const labelledBy = selectTrigger?.getAttribute("aria-labelledby") ?? "";
    const labelIds = labelledBy.trim().split(/\s+/).filter(Boolean);
    const labelText = labelIds
      .map(id => document.getElementById(id)?.textContent?.trim() ?? "")
      .filter(Boolean)
      .join(" ");
    return { pressed, labelledBy, labelText };
  }, targetSectorIdx);
  assert.equal(afterKey.pressed, "true", `keyboard Enter did not select wheel sector: ${JSON.stringify(afterKey)}`);
  assert.ok(afterKey.labelledBy && afterKey.labelText.length > 0, `SourceSelect missing valid aria-labelledby: ${JSON.stringify(afterKey)}`);

  // Verify multi-mode preview tabs (edge semicircle, dual-ring corner fan, live sandbox) render cleanly.
  await page.getByRole("button", { name: "贴边", exact: true }).click();
  await nextFrame();
  const edgePreviewShape = await page.locator(".playback-wheel-fan-surface").getAttribute("data-shape");
  assert.equal(edgePreviewShape, "edge", `edge preview tab did not render edge fan: ${edgePreviewShape}`);

  await page.getByRole("button", { name: "贴角", exact: true }).click();
  await nextFrame();
  const cornerPreview = await page.evaluate(() => {
    const el = document.querySelector(".playback-wheel-fan-surface");
    return { shape: el?.getAttribute("data-shape") ?? null, dualRing: el?.getAttribute("data-dual-ring") ?? null };
  });
  assert.equal(cornerPreview.shape, "corner", `corner preview tab did not render corner fan: ${JSON.stringify(cornerPreview)}`);
  assert.equal(cornerPreview.dualRing, "true", `corner preview tab did not render dual ring for 7 slots: ${JSON.stringify(cornerPreview)}`);

  await page.getByRole("button", { name: "试划", exact: true }).click();
  await nextFrame();
  const sandboxVisible = await page.locator(".ios-wheel-sandbox").isVisible();
  assert.equal(sandboxVisible, true, "sandbox preview tab did not render interactive stage");
  report.passed.push("settings-zero-mount-writes-a11y-and-multimode-preview");

  assert.deepEqual(errors, []);
  assert.deepEqual(report.external, []);
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.error = String(error.stack || error);
  await page?.screenshot({ path: join(output, "failure.png"), fullPage: true, animations: "disabled" }).catch(() => {});
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser?.close();
  await vite?.close();
  console.log(`Artifacts: ${output}`);
}
