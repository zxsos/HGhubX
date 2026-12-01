import { Script } from "node:vm";

// 静态开发预检；导入、QuickJS 执行、验签和真实网络仍由 Rust 宿主负责。
// 字节上限和 v1 字段约束参照 src-tauri/src/source/manifest.rs。
const MAX_CODE_BYTES = 256 * 1024;
const MAX_PACKAGE_BYTES = 512 * 1024;
const MAX_U32 = 0xffff_ffff;

function fail(field, reason) {
  throw new Error(`${field}：${reason}`);
}

// Rust str::trim 使用 Unicode White_Space；不要用包含 BOM 的 JS trim 替代。
const trim = (value) => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
const absent = (value) => value === undefined || value === null;
const isBoolean = (value) => typeof value === "boolean";
const chars = (value) => Array.from(value).length;

function object(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(field, "必须是对象");
  return value;
}

function string(value, field) {
  if (typeof value !== "string") fail(field, "必须是字符串");
  return value;
}

function fields(record, path, names, predicate, reason) {
  for (const name of names) {
    if (record[name] !== undefined && !predicate(record[name])) fail(`${path}.${name}`, reason);
  }
}

function list(value, field, max) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(field, "必须是数组");
  if (value.length > max) fail(field, `最多 ${max} 项`);
  return value;
}

function text(value, field, max, noHtml = false) {
  const normalized = trim(string(value, field));
  if (!normalized || chars(normalized) > max || (noHtml && /[<>]/u.test(normalized))) {
    fail(field, `不能为空，最多 ${max} 字符${noHtml ? "，且不能包含 HTML 标签" : ""}`);
  }
  return normalized;
}

function validVersion(value) {
  const parts = trim(value).split("-", 1)[0].split(".");
  return parts.length === 3
    && parts.every((part) => /^\+?[0-9]+$/u.test(part) && Number(part) <= MAX_U32)
    && Buffer.byteLength(value) <= 32
    && !value.includes("..") && !/[\\/]/u.test(value);
}

function urls(value, field, max) {
  const entries = list(value, field, max);
  entries.forEach((entry, index) => {
    const path = `${field}[${index}]`;
    const raw = string(entry, path);
    if (/\p{Cc}/u.test(raw)) fail(path, "地址不得包含控制字符");
    let url;
    try {
      url = new URL(raw);
    } catch {
      fail(path, "必须是有效的 HTTPS 地址");
    }
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
      fail(path, "必须是带主机名且不含认证信息的 HTTPS 地址");
    }
    const host = url.hostname.replace(/\.+$/u, "").toLowerCase();
    if (["tauri.localhost", "hg.localhost", "ipc.localhost"].includes(host)) {
      fail(path, "不能使用应用内协议主机名");
    }
    // 不做 DNS、IP 路由或重定向探测；这些策略由宿主按当前模式执行。
  });
  return entries.length;
}

function bools(value, path, names, optionalNames = []) {
  if (value === undefined) return {};
  const record = object(value, path);
  fields(record, path, names, isBoolean, "必须是布尔值");
  for (const name of optionalNames) {
    if (!absent(record[name]) && !isBoolean(record[name])) fail(`${path}.${name}`, "必须是布尔值或 null");
  }
  return record;
}

function sortList(value, field) {
  let defaults = 0;
  list(value, field, 16).forEach((entry, index) => {
    const path = `${field}[${index}]`;
    if (typeof entry === "string") {
      text(entry, path, 32);
      return;
    }
    const sort = object(entry, path);
    text(sort.key, `${path}.key`, 32);
    text(sort.name, `${path}.name`, 32);
    fields(sort, path, ["default"], isBoolean, "必须是布尔值");
    if (sort.default === true && ++defaults > 1) fail(field, "最多只能指定一个默认排序");
  });
}

function catalogList(value, field, max, channel = false) {
  list(value, field, max).forEach((entry, index) => {
    const path = `${field}[${index}]`;
    const item = object(entry, path);
    text(item.id, `${path}.id`, 64);
    text(item.label, `${path}.label`, 64, true);
    if (!absent(item.icon)) text(item.icon, `${path}.icon`, 24, true);
    sortList(item.sorts, `${path}.sorts`);
    if (!channel) return;
    if (!absent(item.kind)) string(item.kind, `${path}.kind`);
    if (absent(item.preview)) return;
    const preview = object(item.preview, `${path}.preview`);
    if (!absent(preview.limit) && (!Number.isInteger(preview.limit) || preview.limit < 1 || preview.limit > 20)) {
      fail(`${path}.preview.limit`, "必须是 1 至 20 之间的整数");
    }
    for (const key of ["cate", "moreLabel", "moreCate", "moreName"]) {
      if (!absent(preview[key])) text(preview[key], `${path}.preview.${key}`, 64, true);
    }
    if (!absent(preview.moreKind) && !["channel", "ranks"].includes(preview.moreKind)) {
      fail(`${path}.preview.moreKind`, "必须是 channel 或 ranks");
    }
  });
}

function isCanonicalEncoding(value, encoding, size) {
  const decoded = Buffer.from(value, encoding);
  return decoded.length === size && decoded.toString(encoding) === value;
}

function imageMaterial(value, field) {
  const raw = string(value, field);
  if (raw.length === 16 && !/[^\x00-\x7f]/u.test(raw)) return;
  const normalized = trim(raw);
  if (!isCanonicalEncoding(normalized, "base64", 16) && !isCanonicalEncoding(normalized, "base64url", 16)) {
    fail(field, "必须是 16 字节 ASCII，或解码为 16 字节的 Base64 / Base64URL");
  }
}

/** 仅检查形状，不验签，也不影响客户端的信任策略。 */
export function validateSourceSignatureShape(pkg) {
  if (absent(pkg.signature)) return;
  const signature = object(pkg.signature, "signature");
  if (string(signature.algorithm, "signature.algorithm").toLowerCase() !== "ed25519") {
    fail("signature.algorithm", "必须是 ed25519");
  }
  fields(signature, "signature", ["keyId"], (value) => typeof value === "string", "必须是字符串");
  const sig = string(signature.sig, "signature.sig");
  if (absent(signature.publicKey)) return;
  const publicKey = trim(string(signature.publicKey, "signature.publicKey"));
  // 正式宿主在没有受信公钥且包未附非空公钥时按未签名处理。
  if (!publicKey) return;
  if (!isCanonicalEncoding(publicKey, "base64url", 32)) fail("signature.publicKey", "必须是 32 字节无填充 Base64URL");
  if (!isCanonicalEncoding(trim(sig), "base64url", 64)) fail("signature.sig", "必须是 64 字节无填充 Base64URL");
}

/** 校验将要打包的 v1 对象；失败仅输出字段位置，不输出插件内容或网址。 */
export function validateSourcePackage(pkg) {
  object(pkg, "package");
  let serialized;
  try {
    serialized = JSON.stringify(pkg);
  } catch {
    fail("package", "必须能够序列化为 JSON");
  }
  if (Buffer.byteLength(serialized) > MAX_PACKAGE_BYTES) fail("package", "序列化后不能超过 512 KiB");
  if (pkg.schemaVersion !== 1) fail("schemaVersion", "必须是数字 1");
  const manifest = object(pkg.manifest, "manifest");
  if (manifest.schemaVersion !== 1) fail("manifest.schemaVersion", "必须是数字 1");
  if (trim(string(manifest.apiVersion, "manifest.apiVersion")) !== "1") fail("manifest.apiVersion", "必须是字符串 1");
  const id = string(manifest.id, "manifest.id");
  if (id.length < 3 || id.length > 96 || id.includes("..") || /[^a-z0-9._-]/u.test(id)
    || !/^[a-z0-9]/u.test(id) || !/[a-z0-9]$/u.test(id)) {
    fail("manifest.id", "必须是 3 至 96 位小写字母、数字、点、横杠或下划线；首尾为字母或数字且不含连续点");
  }
  if (!validVersion(string(manifest.version, "manifest.version"))) {
    fail("manifest.version", "必须是客户端支持的版本号，例如 1.0.0");
  }
  text(manifest.name, "manifest.name", 80, true);
  fields(manifest, "manifest", ["description", "author"], (value) => typeof value === "string", "必须是字符串");
  const runtime = object(manifest.runtime, "manifest.runtime");
  if (runtime.kind !== "quickjs") fail("manifest.runtime.kind", "必须是 quickjs");
  if (runtime.entry !== undefined) {
    const entry = string(runtime.entry, "manifest.runtime.entry");
    if (entry.includes("..") || /^[\\/]/u.test(entry)) fail("manifest.runtime.entry", "包含非法路径");
  }

  const network = manifest.network === undefined ? {} : object(manifest.network, "manifest.network");
  const hasNetwork = ["origins", "mediaOrigins", "publishOrigins"]
    .map((name) => urls(network[name], `manifest.network.${name}`, 16))
    .some(Boolean);
  urls(pkg.updateUrls, "updateUrls", 8);

  const caps = bools(manifest.capabilities, "manifest.capabilities", ["home", "search", "posts", "account", "lines"]);
  bools(caps.catalog, "manifest.capabilities.catalog", ["categories", "tags", "rankings", "authors"], ["topics"]);
  const detail = bools(caps.detail, "manifest.capabilities.detail", ["episodes", "related", "comments"]);
  const playback = bools(caps.playback, "manifest.capabilities.playback", ["hls", "mp4", "subtitles"]);
  if (caps.search !== true) fail("manifest.capabilities.search", "必须启用核心搜索能力");
  if (detail.episodes !== true) fail("manifest.capabilities.detail.episodes", "必须启用核心选集能力");
  if (hasNetwork && playback.hls !== true && playback.mp4 !== true) {
    fail("manifest.capabilities.playback", "联网源必须启用 hls 或 mp4");
  }

  const code = string(pkg.code, "code");
  if (!trim(code)) fail("code", "脚本不能为空");
  if (Buffer.byteLength(code) > MAX_CODE_BYTES) fail("code", "脚本不能超过 256 KiB");
  if (!absent(manifest.media)) {
    const media = object(manifest.media, "manifest.media");
    if (!absent(media.imageDecrypt)) {
      const decrypt = object(media.imageDecrypt, "manifest.media.imageDecrypt");
      if (string(decrypt.algorithm, "manifest.media.imageDecrypt.algorithm").toLowerCase() !== "aes-128-cbc") {
        fail("manifest.media.imageDecrypt.algorithm", "必须是 aes-128-cbc");
      }
      imageMaterial(decrypt.key, "manifest.media.imageDecrypt.key");
      imageMaterial(decrypt.iv, "manifest.media.imageDecrypt.iv");
    }
  }
  if (!absent(manifest.catalog)) {
    const catalog = object(manifest.catalog, "manifest.catalog");
    catalogList(catalog.shortcuts, "manifest.catalog.shortcuts", 8);
    catalogList(catalog.channels, "manifest.catalog.channels", 24, true);
  }
  if (!absent(manifest.links)) {
    const links = object(manifest.links, "manifest.links");
    if (!absent(links.videoIdPathPattern)) {
      const pathPattern = string(links.videoIdPathPattern, "manifest.links.videoIdPathPattern");
      if (!trim(pathPattern) || Buffer.byteLength(pathPattern) > 128) {
        fail("manifest.links.videoIdPathPattern", "不能为空或超过 128 字节");
      }
    }
  }
  validateSourceSignatureShape(pkg);
}

/** 按宿主包装编译 JavaScript，不执行插件；V8 检查不是 QuickJS 导入验证。 */
export function checkSourceScriptSyntax(code) {
  string(code, "code");
  const wrapped = `const __mod = { exports: {} };\n(function(module, exports, host) {\n${code}\n})(__mod, __mod.exports, globalThis.host);\nglobalThis.__SOURCE__ = (__mod.exports && Object.keys(__mod.exports).length) ? __mod.exports : (globalThis.source || __mod.exports);\n`;
  try {
    new Script(wrapped, { filename: "source.js", lineOffset: -2 });
  } catch (error) {
    const line = /^source\.js:(\d+)\b/u.exec(error.stack ?? "")?.[1];
    fail("code", `JavaScript 语法检查失败${line ? `（第 ${line} 行附近）` : ""}`);
  }
}
