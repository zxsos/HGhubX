#!/usr/bin/env node
// 发版后把新版本写入仓库根目录 altstore.json（AltStore / SideStore 源）。
// 用法：node scripts/update-altstore-source.mjs <version> [--ipa <本地 ipa 路径>] [--size <字节数>] [--date YYYY-MM-DD] [--notes "说明"]
// 未给 --ipa/--size 时通过 GitHub API 读取该版本 IPA 资产大小。
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const version = (args[0] || "").trim();
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("用法: node scripts/update-altstore-source.mjs <x.y.z> [--ipa file] [--size bytes] [--date YYYY-MM-DD] [--notes text]");
  process.exit(1);
}
const opt = (name) => {
  const i = args.indexOf(name);
  return i > 0 ? args[i + 1] : undefined;
};

const REPO = "zxsos/HGhubX";
const asset = `HGhubX_${version}_ios.ipa`;
const downloadURL = `https://github.com/${REPO}/releases/download/v${version}/${asset}`;

let size = Number(opt("--size"));
if (!size && opt("--ipa")) size = fs.statSync(opt("--ipa")).size;
if (!size) {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/v${version}`, {
    headers: { Accept: "application/vnd.github+json", ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
  });
  if (!res.ok) throw new Error(`读取 v${version} Release 失败: HTTP ${res.status}`);
  size = (await res.json()).assets?.find((a) => a.name === asset)?.size;
}
if (!Number.isInteger(size) || size <= 0) {
  console.error(`未找到 ${asset} 的有效大小`);
  process.exit(1);
}

const file = path.join(process.cwd(), "altstore.json");
const source = JSON.parse(fs.readFileSync(file, "utf8"));
const app = source.apps[0];
const entry = {
  version,
  date: opt("--date") || new Date().toISOString().slice(0, 10),
  size,
  downloadURL,
  localizedDescription: opt("--notes") || `HGhubX ${version}`,
  minOSVersion: app.versions[0]?.minOSVersion || "13.0",
};
app.versions = [entry, ...app.versions.filter((v) => v.version !== version)];
fs.writeFileSync(file, `${JSON.stringify(source, null, 2)}\n`);
console.log(`altstore.json -> ${version} (${size} bytes)`);
