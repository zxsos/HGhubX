#!/usr/bin/env node
// Bridges GitHub Actions release.yml to Codemagic REST API v3 (https://codemagic.io/api/v3)
// when APPLE_BUILD_BACKEND=codemagic. Triggers `apple-release`, polls until completion,
// cancels the remote Codemagic build on SIGTERM/SIGINT, and downloads verified macOS/iOS
// artifacts into artifacts-macos/ and artifacts-ios/.
import fs from "node:fs";
import path from "node:path";

const API_BASE = "https://codemagic.io";
const POLL_INTERVAL_MS = 20_000;
const MAX_WAIT_MS = 115 * 60 * 1000;

const token = (process.env.CODEMAGIC_API_TOKEN ?? "").trim();
const appId = (process.env.CODEMAGIC_APP_ID ?? "").trim();
const refType = (process.env.GITHUB_REF_TYPE ?? "branch").trim();
const refName = (process.env.GITHUB_REF_NAME ?? "").trim();
const version = (process.env.APP_VERSION ?? "").trim();
const buildMacos = process.env.BUILD_MACOS === "true";
const buildIos = process.env.BUILD_IOS === "true";
const quick = process.env.QUICK === "true";
const updaterMode = (process.env.UPDATER_MODE ?? "off").trim();
const updaterPublicKey = (process.env.TAURI_UPDATER_PUBLIC_KEY ?? "").trim();

function fail(message) {
  console.error(`[codemagic-apple] ${message}`);
  process.exit(1);
}

if (!token) {
  fail("Missing CODEMAGIC_API_TOKEN secret. Add it in GitHub Actions Secrets, or set repository variable APPLE_BUILD_BACKEND=github to use GitHub-hosted Apple runners.");
}
if (!appId) {
  fail("Missing CODEMAGIC_APP_ID variable. Set it in GitHub Actions Variables, or set APPLE_BUILD_BACKEND=github to fall back to GitHub-hosted Apple runners.");
}
if (!refName) fail("Missing GITHUB_REF_NAME");
if (!version) fail("Missing APP_VERSION");
if (!buildMacos && !buildIos) fail("Neither BUILD_MACOS nor BUILD_IOS is true");

async function apiJson(method, apiPath, body) {
  const res = await fetch(`${API_BASE}${apiPath}`, {
    method,
    headers: {
      "x-auth-token": token,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON response body
  }
  if (!res.ok) {
    const detail = json?.message || json?.error || text.slice(0, 300);
    throw new Error(`Codemagic API ${method} ${apiPath} failed (${res.status}): ${detail}`);
  }
  return json;
}

async function apiText(apiPath) {
  const res = await fetch(`${API_BASE}${apiPath}`, {
    headers: { "x-auth-token": token },
  });
  if (!res.ok) return "";
  return await res.text();
}

async function downloadFile(url, destPath, expectedBytes) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url, { headers: { "x-auth-token": token } });
    if (!res.ok) {
      if (attempt === 3) {
        throw new Error(`Failed to download ${path.basename(destPath)} (${res.status})`);
      }
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      continue;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (typeof expectedBytes === "number" && expectedBytes > 0 && buf.length !== expectedBytes) {
      if (attempt === 3) {
        throw new Error(`Size mismatch for ${path.basename(destPath)}: expected ${expectedBytes}, got ${buf.length}`);
      }
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      continue;
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, buf);
    return buf.length;
  }
  return 0;
}

let activeBuildId = null;
async function cancelRemoteBuild(signal) {
  if (!activeBuildId) process.exit(143);
  const id = activeBuildId;
  activeBuildId = null;
  console.error(`[codemagic-apple] Received ${signal}, cancelling Codemagic build ${id}...`);
  try {
    await apiJson("POST", `/api/v3/builds/${id}/cancel`);
  } catch (err) {
    console.error(`[codemagic-apple] Cancel request failed: ${err.message}`);
  }
  process.exit(143);
}
process.on("SIGTERM", () => { void cancelRemoteBuild("SIGTERM"); });
process.on("SIGINT", () => { void cancelRemoteBuild("SIGINT"); });

const variables = {
  APP_VERSION: version,
  BUILD_MACOS: buildMacos ? "true" : "false",
  BUILD_IOS: buildIos ? "true" : "false",
  QUICK: quick ? "true" : "false",
  UPDATER_MODE: updaterMode,
};
if (updaterPublicKey && updaterMode === "release") {
  variables.TAURI_UPDATER_PUBLIC_KEY = updaterPublicKey;
}

const payload = {
  workflow_id: "apple-release",
  ...(refType === "tag" ? { tag: refName } : { branch: refName }),
  environment: { variables },
};

console.log(
  `[codemagic-apple] Starting apple-release on Codemagic (${refType}=${refName}, version=${version}, macos=${buildMacos}, ios=${buildIos}, quick=${quick}, updater=${updaterMode})...`,
);
const started = await apiJson("POST", `/api/v3/apps/${encodeURIComponent(appId)}/builds`, payload);
const buildId = started?.data?.id;
if (!buildId) {
  fail(`Codemagic did not return a build id: ${JSON.stringify(started)}`);
}
activeBuildId = buildId;
console.log(`[codemagic-apple] Codemagic build started: https://codemagic.io/app/${appId}/build/${buildId}`);

const deadline = Date.now() + MAX_WAIT_MS;
let lastStatus = "";
let finalBuild = null;

while (Date.now() < deadline) {
  const res = await apiJson("GET", `/api/v3/builds/${encodeURIComponent(buildId)}`);
  const build = res?.data;
  const status = build?.status ?? "unknown";
  if (status !== lastStatus) {
    console.log(`[codemagic-apple] Build ${buildId} status: ${status}`);
    lastStatus = status;
  }
  if (["finished", "failed", "canceled", "timeout", "skipped"].includes(status)) {
    finalBuild = build;
    activeBuildId = null;
    break;
  }
  await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
}

if (!finalBuild) {
  await cancelRemoteBuild("TIMEOUT");
}

if (finalBuild.status !== "finished") {
  console.error(`[codemagic-apple] Codemagic build ended with status '${finalBuild.status}'. Fetching failed step logs...`);
  try {
    const actionsRes = await apiJson("GET", `/api/v3/builds/${encodeURIComponent(buildId)}/actions`);
    const actions = Array.isArray(actionsRes?.data) ? actionsRes.data : [];
    for (const act of actions) {
      if (act.status === "failed" || act.status === "timeout" || act.status === "canceled") {
        console.error(`[codemagic-apple] Failed step: ${act.name} (${act.status})`);
        if (act.id) {
          const logText = await apiText(`/api/v3/builds/${encodeURIComponent(buildId)}/actions/${encodeURIComponent(act.id)}/log`);
          const tail = logText.split(/\r?\n/).slice(-120).join("\n");
          if (tail.trim()) console.error(tail);
        }
      }
    }
  } catch (err) {
    console.error(`[codemagic-apple] Could not fetch failed action logs: ${err.message}`);
  }
  fail(`Codemagic build ${buildId} did not finish successfully (status=${finalBuild.status})`);
}

const artifacts = Array.isArray(finalBuild.artifacts) ? finalBuild.artifacts : [];
console.log(`[codemagic-apple] Build finished with ${artifacts.length} artifact(s).`);

const macosDir = path.resolve("artifacts-macos");
const iosDir = path.resolve("artifacts-ios");
fs.rmSync(macosDir, { recursive: true, force: true });
fs.rmSync(iosDir, { recursive: true, force: true });

const expectedMacos = new Set();
if (buildMacos) {
  expectedMacos.add(`HGhubX_${version}_arm64.dmg`);
  if (!quick) expectedMacos.add(`HGhubX_${version}_x86_64.dmg`);
  if (updaterMode !== "off") {
    expectedMacos.add(`HGhubX_${version}_arm64.app.tar.gz`);
    if (!quick) expectedMacos.add(`HGhubX_${version}_x86_64.app.tar.gz`);
  }
}
const expectedIos = new Set();
if (buildIos) {
  expectedIos.add(`HGhubX_${version}_ios.ipa`);
}

const downloadedMacos = new Set();
const downloadedIos = new Set();

for (const art of artifacts) {
  const baseName = path.basename(art.name ?? "");
  const url = art.short_lived_download_url;
  if (!baseName || !url) continue;
  if (expectedMacos.has(baseName)) {
    const bytes = await downloadFile(url, path.join(macosDir, baseName), art.size_in_bytes);
    console.log(`[codemagic-apple] Downloaded macOS artifact: ${baseName} (${(bytes / 1048576).toFixed(1)} MiB)`);
    downloadedMacos.add(baseName);
  } else if (expectedIos.has(baseName)) {
    const bytes = await downloadFile(url, path.join(iosDir, baseName), art.size_in_bytes);
    console.log(`[codemagic-apple] Downloaded iOS artifact: ${baseName} (${(bytes / 1048576).toFixed(1)} MiB)`);
    downloadedIos.add(baseName);
  }
}

const missingMacos = [...expectedMacos].filter((f) => !downloadedMacos.has(f));
if (missingMacos.length > 0) {
  fail(`Missing expected macOS artifact(s) from Codemagic: ${missingMacos.join(", ")}`);
}
const missingIos = [...expectedIos].filter((f) => !downloadedIos.has(f));
if (missingIos.length > 0) {
  fail(`Missing expected iOS artifact(s) from Codemagic: ${missingIos.join(", ")}`);
}

console.log("[codemagic-apple] All expected Apple artifacts downloaded and verified.");
