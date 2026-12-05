#!/usr/bin/env node
// Runs the stable browser fixtures that do not need ffmpeg, a real Tauri app,
// or upstream network access. Full playback stays in its own workflow.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tests = [
  ["api-loading", "scripts/test-api-loading.mjs"],
  ["channel-autoload-badges", "scripts/test-channel-autoload-badges.mjs"],
  ["storage-migration", "scripts/test-storage-migration.mjs"],
  ["line-selection", "scripts/test-line-selection.mjs"],
  ["diagnostic-copy", "scripts/test-diagnostic-copy.mjs"],
  ["ui-feedback", "scripts/test-ui-feedback.mjs"],
  ["home-refresh-toast", "scripts/test-home-refresh-toast.mjs"],
  ["profile-swipe", "scripts/test-profile-swipe.mjs"],
  ["channel-swipe", "scripts/test-channel-swipe.mjs"],
  ["posts-tabs", "scripts/test-posts-tabs.mjs"],
  ["category-hitbox", "scripts/test-category-hitbox.mjs"],
  ["haptic-tap", "scripts/test-haptic-tap.mjs"],
  ["metric-sort", "scripts/test-metric-sort.mjs"],
  ["home-controls", "tests/test-home-controls.mjs"],
  ["playback-lock", "scripts/test-playback-lock.mjs"],
  ["mobile-orientation", "scripts/test-mobile-orientation.mjs"],
  ["duo-layout", "scripts/test-duo-layout.mjs"],
  ["comments-autoload", "scripts/test-comments-autoload.mjs"],
  ["rank-swipe", "scripts/test-rank-swipe.mjs"],
  ["search-tab-swipe", "scripts/test-search-tab-swipe.mjs"],
  ["search-nav-reset", "scripts/test-search-nav-reset.mjs"],
  ["search-hot-tags", "scripts/test-search-hot-tags.mjs"],
  ["search-authors", "scripts/test-search-authors.mjs"],
  ["profile-nav-reset", "scripts/test-profile-nav-reset.mjs"],
  ["account-sync", "scripts/test-account-sync-empty-state.mjs"],
  ["favorite-status-counts", "scripts/test-favorite-status-counts.mjs"],
  ["favorite-cache", "scripts/test-favorite-cache.mjs"],
  ["picture-enhancement", "scripts/test-picture-enhancement.mjs"],
  ["i18n", "scripts/test-i18n.mjs"],
  ["cross-origin-redirect", "scripts/test-cross-origin-redirect.mjs"],
  ["error-boundary", "scripts/test-error-boundary.mjs"],
  ["ui-resilience", "scripts/test-ui-resilience.mjs"],
];

const failed = [];
const args = process.argv.slice(2).filter((arg) => arg !== "--");
let shardSpec = null;
let listOnly = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--list") {
    listOnly = true;
  } else if (arg === "--shard") {
    shardSpec = args[++i] ?? "";
  } else if (arg.startsWith("--shard=")) {
    shardSpec = arg.slice("--shard=".length);
  } else {
    console.error(`Unknown argument: ${arg}`);
    console.error("Usage: node scripts/test-smoke.mjs [--shard <index>/<total>] [--list]");
    process.exit(2);
  }
}

let selected = tests;
let shardLabel = "";
if (shardSpec !== null) {
  const match = /^(\d+)\/(\d+)$/.exec(shardSpec);
  const index = match ? Number(match[1]) : 0;
  const total = match ? Number(match[2]) : 0;
  if (!match || total < 1 || index < 1 || index > total || total > tests.length) {
    console.error(`Invalid --shard value "${shardSpec}". Expected <1..N>/<N> with 1 <= N <= ${tests.length}.`);
    process.exit(2);
  }
  selected = tests.filter((_entry, idx) => idx % total === index - 1);
  shardLabel = `[${index}/${total}]`;
}

if (listOnly) {
  console.log(`smoke${shardLabel}: ${selected.length}/${tests.length} fixtures: ${selected.map(([name]) => name).join(", ")}`);
  process.exit(0);
}

console.log(`smoke${shardLabel}: running ${selected.length} of ${tests.length} fixtures`);
for (const [name, script] of selected) {
  console.log(`\n=== ${name} ===`);
  const result = spawnSync(process.execPath, [resolve(root, script)], {
    cwd: root,
    env: process.env,
    stdio: "inherit",
    timeout: 8 * 60 * 1000,
    killSignal: "SIGKILL",
  });
  if (result.error) {
    console.error(`FAIL ${name}: ${result.error.message}`);
    failed.push(name);
    continue;
  }
  if (result.status !== 0) {
    console.error(`FAIL ${name}: exit ${result.status ?? "signal"}${result.signal ? ` (${result.signal})` : ""}`);
    failed.push(name);
    continue;
  }
  console.log(`PASS ${name}`);
}

if (failed.length) {
  console.error(`\nsmoke${shardLabel}: ${failed.length} of ${selected.length} failed (${failed.join(", ")})`);
  process.exit(1);
}
console.log(`\nsmoke${shardLabel}: ${selected.length}/${selected.length} passed`);
