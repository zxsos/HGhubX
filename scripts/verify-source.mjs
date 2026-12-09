#!/usr/bin/env node
// Strict QuickJS-like sandbox & live media verifier for HGhubX v1 source plugins.
//
// Usage:
//   node scripts/verify-source.mjs <source-dir | package.json | share.txt> [options]
//
// Options:
//   --search <keyword>   Keyword used for search hit test (default: "a")
//   --skip-media         Skip live cover and playback stream probing
//   --skip-extended      Skip extended capability checks (category/rank/tags/topics/posts/related/comments)
//   --json               Print structured JSON summary
//   --help, -h           Show this help message

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { checkSourceScriptSyntax, validateSourcePackage } from "./lib/source-preflight.mjs";

const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_HTML_RESULTS = 200;
const MAX_STORAGE_KEYS = 64;
const MAX_STORAGE_KEY_BYTES = 128;
const MAX_STORAGE_VAL_BYTES = 32 * 1024;
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

const USAGE = `用法：
  node scripts/verify-source.mjs <源目录 | 成品.json | 分享口令.txt> [选项]

选项：
  --search <关键词>    搜索命中测试词（默认 "a"）
  --skip-media        跳过封面与播放流真实联网探活
  --skip-extended     跳过扩展能力检查（分类/榜单/标签/专题/帖子/相关/评论）
  --json              以 JSON 格式输出汇总结果
  --help, -h          显示本帮助`;

function parseArgs(argv) {
  const args = { target: "", search: "a", skipMedia: false, skipExtended: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--skip-media") args.skipMedia = true;
    else if (a === "--skip-extended") args.skipExtended = true;
    else if (a === "--json") args.json = true;
    else if (a === "--search") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error("--search 缺少关键词参数");
      args.search = v;
    } else if (!a.startsWith("-") && !args.target) {
      args.target = a;
    } else {
      throw new Error(`未知或多余参数：${a}（请查看 --help）`);
    }
  }
  if (!args.help && !args.target) throw new Error("缺少目标路径（源目录、成品 .json 或 .share.txt）");
  return args;
}

function loadTargetPackage(targetPath) {
  const resolved = path.resolve(targetPath);
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    const manifestPath = path.join(resolved, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entry = manifest.runtime?.entry && manifest.runtime.entry !== "inline" ? manifest.runtime.entry : "source.js";
    const entryPath = path.resolve(resolved, entry);
    const code = fs.readFileSync(entryPath, "utf8");
    const meta = { ...manifest };
    const updateUrls = meta.updateUrls === undefined ? [] : meta.updateUrls;
    delete meta.updateUrls;
    delete meta.$schema;
    return {
      pkg: {
        schemaVersion: 1,
        manifest: { ...meta, runtime: { kind: meta.runtime?.kind ?? "quickjs", entry: "inline" } },
        code,
        updateUrls,
      },
      entryLabel: entry,
    };
  }
  if (stat.size > MAX_INPUT_BYTES) throw new Error("输入文件超过 2 MiB 上限");
  const raw = fs.readFileSync(resolved, "utf8").trim();
  if (raw.startsWith("hghubx-src://")) {
    const body = raw.slice("hghubx-src://".length).trim();
    const inflated = zlib.gunzipSync(Buffer.from(body, "base64url"));
    return { pkg: JSON.parse(inflated.toString("utf8")), entryLabel: path.basename(resolved) };
  }
  return { pkg: JSON.parse(raw), entryLabel: path.basename(resolved) };
}

/** Strip comments & string/template literals so forbidden-API scan avoids false positives in prose. */
function stripCodeStringsAndComments(code) {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      const quote = ch;
      out += " ";
      i++;
      while (i < n && code[i] !== quote) {
        if (code[i] === "\\") { i += 2; continue; }
        if (code[i] === "\n") out += "\n";
        i++;
      }
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const FORBIDDEN_PATTERNS = [
  { name: "fetch()", re: /(^|[^\w.$])fetch\s*\(/g, hint: "改用 host.fetchAsync / host.fetch" },
  { name: "new URL()", re: /\bnew\s+URL\s*\(/g, hint: "改用字符串拼接与正则解析" },
  { name: "new URLSearchParams()", re: /\bnew\s+URLSearchParams\s*\(/g, hint: "改用 encodeURIComponent 手动拼查询串" },
  { name: "atob()", re: /(^|[^\w.$])atob\s*\(/g, hint: "改用 host.crypto.base64Decode" },
  { name: "btoa()", re: /(^|[^\w.$])btoa\s*\(/g, hint: "改用 host.crypto.base64Encode" },
  { name: "Buffer", re: /(^|[^\w.$])Buffer\s*\./g, hint: "改用 host.crypto.utf8ToBytes / bytesToUtf8 / base64DecodeBytes" },
  { name: "TextEncoder/TextDecoder", re: /\bnew\s+Text(?:Encoder|Decoder)\s*\(/g, hint: "改用 host.crypto.utf8ToBytes / bytesToUtf8" },
  { name: "console.*", re: /(^|[^\w.$])console\s*\./g, hint: "删除调试输出" },
  { name: "setTimeout/setInterval", re: /(^|[^\w.$])set(?:Timeout|Interval)\s*\(/g, hint: "改用 host.fetch / host.fetchAsync 的 timeoutMs" },
  { name: "AbortController", re: /\bnew\s+AbortController\s*\(/g, hint: "改用 timeoutMs 参数" },
  { name: "DOMParser", re: /\bnew\s+DOMParser\s*\(/g, hint: "改用 host.htmlQuery(html, selector)" },
  { name: "require()", re: /(^|[^\w.$])require\s*\(/g, hint: "插件须单文件自包含，禁止 require" },
  { name: "host.storage.remove/delete/clear", re: /\bhost\.storage\.(?:remove|delete|clear)\s*\(/g, hint: "删除键请用 host.storage.set(key, null)" },
];

function scanForbiddenApis(code) {
  const stripped = stripCodeStringsAndComments(code);
  const lines = stripped.split("\n");
  const hits = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    for (const rule of FORBIDDEN_PATTERNS) {
      rule.re.lastIndex = 0;
      if (rule.re.test(line)) {
        hits.push({ line: idx + 1, name: rule.name, hint: rule.hint });
      }
    }
  }
  return hits;
}

function originAllowed(urlStr, list) {
  let u;
  try { u = new URL(urlStr); } catch { return false; }
  if (u.protocol !== "https:") return false;
  const h = u.hostname.toLowerCase();
  return (list || []).some((entry) => {
    if (typeof entry !== "string") return false;
    if (entry.startsWith("https://*.")) {
      const suffix = entry.slice(10).toLowerCase();
      return h.endsWith(`.${suffix}`) && h.length > suffix.length + 1;
    }
    try { return new URL(entry).origin.toLowerCase() === u.origin.toLowerCase(); } catch { return false; }
  });
}

function parseSetCookies(res) {
  const cookies = {};
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const raw of list) {
    const first = String(raw || "").split(";")[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const k = first.slice(0, eq).trim();
    const v = first.slice(eq + 1).trim();
    if (!k) continue;
    if (/;\s*max-age\s*=\s*0\b/i.test(raw)) cookies[k] = "";
    else cookies[k] = v;
  }
  const cookieHeader = Object.entries(cookies).filter(([, v]) => v !== "").map(([k, v]) => `${k}=${v}`).join("; ");
  return { cookies, cookieHeader };
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function parseHtmlTree(html) {
  const root = { tag: "#root", attrs: {}, children: [], parent: null, innerStart: 0, innerEnd: html.length };
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^<>'"=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
  let lastIndex = 0;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    const parent = stack[stack.length - 1];
    if (m.index > lastIndex) {
      const text = html.slice(lastIndex, m.index);
      if (text) parent.children.push({ text });
    }
    lastIndex = tokenRe.lastIndex;
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      const closeTag = m[1].toLowerCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === closeTag) {
          stack[i].innerEnd = m.index;
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const tag = m[2].toLowerCase();
    const attrSrc = m[3] || "";
    const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
    const attrs = {};
    const attrRe = /([^\s=/>"'`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am;
    while ((am = attrRe.exec(attrSrc)) !== null) {
      const key = am[1].toLowerCase();
      const val = am[2] ?? am[3] ?? am[4] ?? "";
      attrs[key] = decodeHtmlEntities(val);
    }
    const node = { tag, attrs, children: [], parent, innerStart: tokenRe.lastIndex, innerEnd: tokenRe.lastIndex };
    parent.children.push(node);
    if (!selfClose) {
      if (tag === "script" || tag === "style") {
        const endRe = new RegExp(`</${tag}\\s*>`, "i");
        const rest = html.slice(tokenRe.lastIndex);
        const em = endRe.exec(rest);
        if (em) {
          node.innerEnd = tokenRe.lastIndex + em.index;
          const body = rest.slice(0, em.index);
          if (body) node.children.push({ text: body });
          tokenRe.lastIndex = node.innerEnd + em[0].length;
          lastIndex = tokenRe.lastIndex;
        }
      } else {
        stack.push(node);
      }
    }
  }
  if (lastIndex < html.length) {
    stack[stack.length - 1].children.push({ text: html.slice(lastIndex) });
  }
  while (stack.length > 1) {
    stack.pop().innerEnd = html.length;
  }
  return root;
}

function nodeText(node) {
  let out = "";
  for (const child of node.children) {
    if ("text" in child) out += decodeHtmlEntities(child.text);
    else if (child.tag !== "script" && child.tag !== "style") out += nodeText(child);
  }
  return out;
}

function matchSimpleSelector(node, sel) {
  if (!node || !node.tag || node.tag === "#root") return false;
  let rest = sel.trim();
  const pseudoMatch = rest.match(/:(first-child|last-child|nth-child\(\s*(\d+)\s*\))$/i);
  if (pseudoMatch) {
    rest = rest.slice(0, pseudoMatch.index);
    const siblings = (node.parent?.children || []).filter((c) => c.tag);
    const pos = siblings.indexOf(node);
    const kind = pseudoMatch[1].toLowerCase();
    if (kind === "first-child" && pos !== 0) return false;
    if (kind === "last-child" && pos !== siblings.length - 1) return false;
    if (kind.startsWith("nth-child") && pos + 1 !== Number(pseudoMatch[2])) return false;
  }
  const attrChecks = [];
  rest = rest.replace(/\[([^\]]+)\]/g, (_, body) => {
    const m = body.match(/^\s*([^\s~|^$*=]+)(?:\s*([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?\s*$/);
    if (m) attrChecks.push({ name: m[1].toLowerCase(), op: m[2] || "", val: m[3] ?? m[4] ?? m[5] ?? "" });
    return "";
  });
  const tagMatch = rest.match(/^([a-zA-Z][\w:-]*|\*)/);
  if (tagMatch) {
    if (tagMatch[1] !== "*" && node.tag !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const idClasses = rest.match(/[#.][^#.]+/g) || [];
  const nodeClasses = String(node.attrs.class || "").trim().split(/\s+/).filter(Boolean);
  for (const tok of idClasses) {
    if (tok[0] === "#" && node.attrs.id !== tok.slice(1)) return false;
    if (tok[0] === "." && !nodeClasses.includes(tok.slice(1))) return false;
  }
  for (const a of attrChecks) {
    if (!(a.name in node.attrs)) return false;
    const actual = node.attrs[a.name];
    if (a.op === "=" && actual !== a.val) return false;
    if (a.op === "^=" && !actual.startsWith(a.val)) return false;
    if (a.op === "$=" && !actual.endsWith(a.val)) return false;
    if (a.op === "*=" && !actual.includes(a.val)) return false;
    if (a.op === "~=" && !actual.split(/\s+/).includes(a.val)) return false;
    if (a.op === "|=" && !(actual === a.val || actual.startsWith(`${a.val}-`))) return false;
  }
  return true;
}

function matchCompoundChain(node, parts) {
  let idx = parts.length - 1;
  if (!matchSimpleSelector(node, parts[idx].sel)) return false;
  let cur = node;
  while (idx > 0) {
    const comb = parts[idx].comb;
    idx -= 1;
    const targetSel = parts[idx].sel;
    if (comb === ">") {
      cur = cur.parent;
      if (!cur || !matchSimpleSelector(cur, targetSel)) return false;
    } else {
      let anc = cur.parent;
      let found = null;
      while (anc && anc.tag !== "#root") {
        if (matchSimpleSelector(anc, targetSel)) { found = anc; break; }
        anc = anc.parent;
      }
      if (!found) return false;
      cur = found;
    }
  }
  return true;
}

function splitSelectorChain(raw) {
  const tokens = [];
  let buf = "";
  let inBracket = 0;
  let quote = "";
  let comb = " ";
  const flush = (nextComb) => {
    const t = buf.trim();
    if (t) tokens.push({ comb, sel: t });
    buf = "";
    comb = nextComb;
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      buf += ch;
      if (ch === quote && raw[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === "\"" || ch === "'") { quote = ch; buf += ch; continue; }
    if (ch === "[") { inBracket++; buf += ch; continue; }
    if (ch === "]") { inBracket = Math.max(0, inBracket - 1); buf += ch; continue; }
    if (!inBracket && ch === ">") { flush(">"); continue; }
    if (!inBracket && /\s/.test(ch)) {
      if (buf.trim()) flush(" ");
      continue;
    }
    buf += ch;
  }
  flush(" ");
  return tokens;
}

function runHtmlQuery(html, selector) {
  const src = String(html ?? "");
  const sel = String(selector ?? "").trim();
  if (Buffer.byteLength(src) > MAX_RESPONSE_BYTES) throw new Error("HTML_TOO_LARGE (> 2 MiB)");
  if (!sel || Buffer.byteLength(sel) > 256) throw new Error("INVALID_SELECTOR");
  const groups = sel.split(",").map((g) => splitSelectorChain(g.trim())).filter((g) => g.length > 0);
  const tree = parseHtmlTree(src);
  const out = [];
  const walk = (node) => {
    if (out.length >= MAX_HTML_RESULTS) return;
    if (node.tag && node.tag !== "#root" && groups.some((g) => matchCompoundChain(node, g))) {
      out.push({
        text: nodeText(node).trim(),
        html: src.slice(node.innerStart, node.innerEnd),
        attrs: { ...node.attrs },
      });
    }
    for (const child of node.children) {
      if (child.tag) walk(child);
      if (out.length >= MAX_HTML_RESULTS) return;
    }
  };
  walk(tree);
  return out;
}

function decodeCryptoInput(obj, prefix = "data") {
  if (typeof obj === "string") return Buffer.from(obj, "utf8");
  if (obj instanceof Uint8Array) return Buffer.from(obj);
  if (!obj || typeof obj !== "object") return Buffer.alloc(0);
  if (typeof obj[`${prefix}Utf8`] === "string") return Buffer.from(obj[`${prefix}Utf8`], "utf8");
  if (typeof obj[`${prefix}B64`] === "string") return Buffer.from(obj[`${prefix}B64`], "base64");
  if (typeof obj[`${prefix}B64Url`] === "string") return Buffer.from(obj[`${prefix}B64Url`], "base64url");
  if (typeof obj[`${prefix}Hex`] === "string") return Buffer.from(obj[`${prefix}Hex`], "hex");
  return Buffer.alloc(0);
}

function buildCryptoHost() {
  const hashOf = (alg, data) => crypto.createHash(alg).update(decodeCryptoInput(data)).digest();
  const hmacOf = (alg, req) => crypto.createHmac(alg, decodeCryptoInput(req, "key")).update(decodeCryptoInput(req, "data")).digest();
  const encodeOut = (buf) => ({
    ciphertextB64: buf.toString("base64"),
    ciphertextB64Url: buf.toString("base64url"),
    ciphertextHex: buf.toString("hex"),
  });
  const aesAlg = (mode, keyLen, bits) => {
    const b = bits || keyLen * 8;
    if (![128, 192, 256].includes(b) || keyLen * 8 !== b) throw new Error("INVALID_AES_KEY_LENGTH");
    return `aes-${b}-${mode}`;
  };
  const aesEnc = (mode, req) => {
    const key = decodeCryptoInput(req, "key");
    const iv = mode === "ecb" ? null : decodeCryptoInput(req, "iv");
    const plain = decodeCryptoInput(req, "plaintext");
    const cipher = crypto.createCipheriv(aesAlg(mode, key.length, req.bits), key, iv);
    if (mode !== "ctr" && (req.padding === "none" || req.noPadding)) cipher.setAutoPadding(false);
    return encodeOut(Buffer.concat([cipher.update(plain), cipher.final()]));
  };
  const aesDec = (mode, req) => {
    const key = decodeCryptoInput(req, "key");
    const iv = mode === "ecb" ? null : decodeCryptoInput(req, "iv");
    const ct = decodeCryptoInput(req, "ciphertext");
    const decipher = crypto.createDecipheriv(aesAlg(mode, key.length, req.bits), key, iv);
    if (mode !== "ctr" && (req.padding === "none" || req.noPadding)) decipher.setAutoPadding(false);
    const out = Buffer.concat([decipher.update(ct), decipher.final()]);
    return { plaintextUtf8: out.toString("utf8"), plaintextB64: out.toString("base64"), plaintextHex: out.toString("hex") };
  };
  const gcmEnc = (req) => {
    const key = decodeCryptoInput(req, "key");
    const iv = decodeCryptoInput(req, "iv");
    const plain = decodeCryptoInput(req, "plaintext");
    const cipher = crypto.createCipheriv(aesAlg("gcm", key.length, req.bits), key, iv);
    if (req.aadB64) cipher.setAAD(Buffer.from(req.aadB64, "base64"));
    else if (req.aadUtf8) cipher.setAAD(Buffer.from(req.aadUtf8, "utf8"));
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const combined = Buffer.concat([body, tag]);
    return { ...encodeOut(combined), tagB64: tag.toString("base64"), tagHex: tag.toString("hex") };
  };
  const gcmDec = (req) => {
    const key = decodeCryptoInput(req, "key");
    const iv = decodeCryptoInput(req, "iv");
    let ct = decodeCryptoInput(req, "ciphertext");
    let tag = req.tagB64 ? Buffer.from(req.tagB64, "base64") : (req.tagHex ? Buffer.from(req.tagHex, "hex") : null);
    if (!tag) { tag = ct.subarray(ct.length - 16); ct = ct.subarray(0, ct.length - 16); }
    const decipher = crypto.createDecipheriv(aesAlg("gcm", key.length, req.bits), key, iv);
    if (req.aadB64) decipher.setAAD(Buffer.from(req.aadB64, "base64"));
    else if (req.aadUtf8) decipher.setAAD(Buffer.from(req.aadUtf8, "utf8"));
    decipher.setAuthTag(tag);
    const out = Buffer.concat([decipher.update(ct), decipher.final()]);
    return { plaintextUtf8: out.toString("utf8"), plaintextB64: out.toString("base64"), plaintextHex: out.toString("hex") };
  };
  return Object.freeze({
    md5Hex: (s) => hashOf("md5", String(s ?? "")).toString("hex"),
    sha1Hex: (s) => hashOf("sha1", String(s ?? "")).toString("hex"),
    sha256Hex: (s) => hashOf("sha256", String(s ?? "")).toString("hex"),
    sha384Hex: (s) => hashOf("sha384", String(s ?? "")).toString("hex"),
    sha512Hex: (s) => hashOf("sha512", String(s ?? "")).toString("hex"),
    hash: (alg, req) => { const b = hashOf(alg, req); return { hex: b.toString("hex"), b64: b.toString("base64"), b64url: b.toString("base64url") }; },
    hashHex: (alg, req) => hashOf(alg, req).toString("hex"),
    hmacMd5: (req) => hmacOf("md5", req).toString("hex"),
    hmacSha1: (req) => hmacOf("sha1", req).toString("hex"),
    hmacSha256: (req) => hmacOf("sha256", req).toString("hex"),
    hmacSha512: (req) => hmacOf("sha512", req).toString("hex"),
    hmac: (alg, req) => { const b = hmacOf(alg, req); return { hex: b.toString("hex"), b64: b.toString("base64"), b64url: b.toString("base64url") }; },
    aesCbcEncrypt: (req) => aesEnc("cbc", req),
    aesCbcDecrypt: (req) => aesDec("cbc", req),
    aesEcbEncrypt: (req) => aesEnc("ecb", req),
    aesEcbDecrypt: (req) => aesDec("ecb", req),
    aesCtrEncrypt: (req) => aesEnc("ctr", req),
    aesCtrDecrypt: (req) => aesDec("ctr", req),
    aesGcmEncrypt: gcmEnc,
    aesGcmDecrypt: gcmDec,
    aes256GcmEncrypt: (req) => gcmEnc({ ...req, bits: 256 }),
    aes256GcmDecrypt: (req) => gcmDec({ ...req, bits: 256 }),
    pbkdf2: (req) => {
      const out = crypto.pbkdf2Sync(decodeCryptoInput(req, "password"), decodeCryptoInput(req, "salt"), req.iterations || 10000, req.length || 32, req.alg || "sha256");
      return { hex: out.toString("hex"), b64: out.toString("base64"), b64url: out.toString("base64url") };
    },
    hkdf: (req) => {
      const out = Buffer.from(crypto.hkdfSync(req.alg || "sha256", decodeCryptoInput(req, "ikm"), decodeCryptoInput(req, "salt"), decodeCryptoInput(req, "info"), req.length || 32));
      return { hex: out.toString("hex"), b64: out.toString("base64"), b64url: out.toString("base64url") };
    },
    randomBytes: (len = 16) => {
      const n = Math.min(256, Math.max(1, Number(len) || 16));
      const b = crypto.randomBytes(n);
      return { hex: b.toString("hex"), b64: b.toString("base64"), b64url: b.toString("base64url") };
    },
    gzipCompress: (req) => ({ b64: zlib.gzipSync(decodeCryptoInput(req)).toString("base64") }),
    gzip: (req) => ({ b64: zlib.gzipSync(decodeCryptoInput(req)).toString("base64") }),
    gzipDecompress: (req) => { const b = zlib.gunzipSync(decodeCryptoInput(req)); return { utf8: b.toString("utf8"), b64: b.toString("base64") }; },
    gunzip: (req) => { const b = zlib.gunzipSync(decodeCryptoInput(req)); return { utf8: b.toString("utf8"), b64: b.toString("base64") }; },
    zlibDeflate: (req) => ({ b64: zlib.deflateSync(decodeCryptoInput(req)).toString("base64") }),
    zlibInflate: (req) => { const b = zlib.inflateSync(decodeCryptoInput(req)); return { utf8: b.toString("utf8"), b64: b.toString("base64") }; },
    deflateRaw: (req) => ({ b64: zlib.deflateRawSync(decodeCryptoInput(req)).toString("base64") }),
    inflateRaw: (req) => { const b = zlib.inflateRawSync(decodeCryptoInput(req)); return { utf8: b.toString("utf8"), b64: b.toString("base64") }; },
    base64Encode: (s) => Buffer.from(String(s ?? ""), "utf8").toString("base64"),
    base64Decode: (s) => Buffer.from(String(s ?? ""), "base64").toString("utf8"),
    base64EncodeBytes: (b) => Buffer.from(b).toString("base64"),
    base64DecodeBytes: (s) => new Uint8Array(Buffer.from(String(s ?? ""), "base64")),
    utf8ToBytes: (s) => new Uint8Array(Buffer.from(String(s ?? ""), "utf8")),
    bytesToUtf8: (b) => Buffer.from(b).toString("utf8"),
    hexEncodeBytes: (b) => Buffer.from(b).toString("hex"),
    hexDecodeBytes: (s) => new Uint8Array(Buffer.from(String(s ?? ""), "hex")),
    base64ToHex: (s) => Buffer.from(String(s ?? ""), "base64").toString("hex"),
    hexToBase64: (s) => Buffer.from(String(s ?? ""), "hex").toString("base64"),
    utf8ToHex: (s) => Buffer.from(String(s ?? ""), "utf8").toString("hex"),
    hexToUtf8: (s) => Buffer.from(String(s ?? ""), "hex").toString("utf8"),
  });
}

function syncFetchWorker(req, allowedOrigins) {
  const url = String(req?.url || "");
  if (!originAllowed(url, allowedOrigins)) {
    throw new Error(`ORIGIN_NOT_ALLOWED: ${url}（必须在 manifest.network.origins 中声明，mediaOrigins 不计入）`);
  }
  const timeoutMs = Math.min(20000, Math.max(2000, Number(req.timeoutMs) || 10000));
  const payload = JSON.stringify({
    url,
    method: String(req.method || "GET").toUpperCase(),
    headers: req.headers || {},
    cookies: req.cookies ?? null,
    body: req.body ?? null,
    redirect: req.redirect === "manual" ? "manual" : "follow",
    responseType: req.responseType === "base64" ? "base64" : "text",
    timeoutMs,
    maxBytes: MAX_RESPONSE_BYTES,
  });
  const runner = `
    const req = JSON.parse(process.env.__HG_REQ__);
    const headers = { ...req.headers };
    if (typeof req.cookies === "string" && req.cookies) headers.Cookie = req.cookies;
    else if (req.cookies && typeof req.cookies === "object") {
      headers.Cookie = Object.entries(req.cookies).filter(([,v]) => v != null && v !== "").map(([k,v]) => k + "=" + v).join("; ");
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), req.timeoutMs);
    try {
      const r = await fetch(req.url, {
        method: req.method,
        headers,
        body: ["POST","PUT","DELETE"].includes(req.method) && req.body != null ? String(req.body) : undefined,
        redirect: req.redirect,
        signal: ctrl.signal,
      });
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > req.maxBytes) throw new Error("RESPONSE_TOO_LARGE (> 2 MiB)");
      const cookies = {};
      for (const raw of (typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [])) {
        const first = String(raw || "").split(";")[0];
        const eq = first.indexOf("=");
        if (eq > 0) cookies[first.slice(0, eq).trim()] = /;\\s*max-age\\s*=\\s*0\\b/i.test(raw) ? "" : first.slice(eq + 1).trim();
      }
      const cookieHeader = Object.entries(cookies).filter(([,v]) => v !== "").map(([k,v]) => k + "=" + v).join("; ");
      process.stdout.write(JSON.stringify({
        ok: r.ok, status: r.status, url: r.url,
        headers: Object.fromEntries(r.headers.entries()),
        cookies, cookieHeader,
        text: req.responseType === "base64" ? "" : buf.toString("utf8"),
        bodyBase64: req.responseType === "base64" ? buf.toString("base64") : undefined,
      }));
    } finally { clearTimeout(t); }
  `;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", runner], {
    env: { ...process.env, __HG_REQ__: payload },
    timeout: timeoutMs + 3000,
    maxBuffer: MAX_RESPONSE_BYTES * 3,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error((res.stderr || res.error?.message || "SYNC_FETCH_FAILED").trim());
  }
  return JSON.parse(res.stdout);
}

function createStrictSandbox(pkg, entryLabel, storageMap, stats) {
  const manifest = pkg.manifest;
  const allowedOrigins = [...(manifest.network?.origins || []), ...(manifest.network?.publishOrigins || [])];
  const baseUrl = (manifest.network?.origins || []).find((o) => !o.includes("*")) || "";
  let inflight = 0;
  let totalAsync = 0;

  const doFetchAsync = async (req) => {
    const url = String(req?.url || "");
    if (!originAllowed(url, allowedOrigins)) {
      throw new Error(`ORIGIN_NOT_ALLOWED: ${url}（必须在 manifest.network.origins 中声明，mediaOrigins 不计入）`);
    }
    if (inflight >= 8) throw new Error("TOO_MANY_INFLIGHT_FETCH_ASYNC (> 8)");
    if (totalAsync >= 32) throw new Error("TOO_MANY_PENDING_FETCH_ASYNC (> 32)");
    inflight += 1;
    totalAsync += 1;
    const ctrl = new AbortController();
    const timeoutMs = Math.min(20000, Math.max(2000, Number(req.timeoutMs) || 10000));
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const headers = { ...(req.headers || {}) };
      if (typeof req.cookies === "string" && req.cookies) headers.Cookie = req.cookies;
      else if (req.cookies && typeof req.cookies === "object") {
        headers.Cookie = Object.entries(req.cookies).filter(([, v]) => v != null && v !== "").map(([k, v]) => `${k}=${v}`).join("; ");
      }
      const method = String(req.method || "GET").toUpperCase();
      const res = await fetch(url, {
        method,
        headers,
        body: ["POST", "PUT", "DELETE"].includes(method) && req.body != null ? String(req.body) : undefined,
        redirect: req.redirect === "manual" ? "manual" : "follow",
        signal: ctrl.signal,
      });
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_RESPONSE_BYTES) throw new Error("RESPONSE_TOO_LARGE (> 2 MiB)");
      const { cookies, cookieHeader } = parseSetCookies(res);
      return {
        ok: res.ok,
        status: res.status,
        url: res.url,
        headers: Object.fromEntries(res.headers.entries()),
        cookies,
        cookieHeader,
        text: req.responseType === "base64" ? "" : buf.toString("utf8"),
        bodyBase64: req.responseType === "base64" ? buf.toString("base64") : undefined,
      };
    } finally {
      clearTimeout(timer);
      inflight -= 1;
    }
  };

  const host = Object.freeze({
    info: Object.freeze({
      sourceId: manifest.id,
      name: manifest.name,
      version: manifest.version,
      baseUrl,
      origins: Object.freeze([...(manifest.network?.origins || [])]),
      mediaOrigins: Object.freeze([...(manifest.network?.mediaOrigins || [])]),
      publishOrigins: Object.freeze([...(manifest.network?.publishOrigins || [])]),
      networkMode: manifest.network?.mode === "browser" ? "browser" : "http",
      limits: Object.freeze({ maxHtmlBytes: MAX_RESPONSE_BYTES, maxResponseBytes: MAX_RESPONSE_BYTES, timeoutMs: 12000 }),
    }),
    auth: Object.freeze({ token: null }),
    fetch(req) {
      stats.syncFetchCalls += 1;
      return syncFetchWorker(req, allowedOrigins);
    },
    fetchAsync: doFetchAsync,
    browserFetch() {
      throw new Error("browserFetch 需在 HGhubX 客户端内实测（离线脚本不含隔离 WebView）");
    },
    htmlQuery: runHtmlQuery,
    crypto: buildCryptoHost(),
    storage: Object.freeze({
      get: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
      set: (k, v) => {
        const key = String(k ?? "");
        if (Buffer.byteLength(key) > MAX_STORAGE_KEY_BYTES) throw new Error("STORAGE_KEY_TOO_LONG (> 128B)");
        if (v === null || v === undefined) { storageMap.delete(key); return; }
        const val = String(v);
        if (Buffer.byteLength(val) > MAX_STORAGE_VAL_BYTES) throw new Error("STORAGE_VAL_TOO_LARGE (> 32 KiB)");
        if (!storageMap.has(key) && storageMap.size >= MAX_STORAGE_KEYS) throw new Error("STORAGE_QUOTA_EXCEEDED (> 64 keys)");
        storageMap.set(key, val);
      },
    }),
  });

  // Intentionally omit Node/Browser globals (URL, fetch, console, Buffer, atob, setTimeout, require, etc.).
  const ctx = vm.createContext({ host });
  vm.runInContext(
    `const __mod = { exports: {} };\n(function(module, exports, host) {\n${pkg.code}\n})(__mod, __mod.exports, host);\n__mod.exports;`,
    ctx,
    { filename: entryLabel, timeout: 12000 },
  );
  const exportsObj = vm.runInContext("__mod.exports", ctx);
  return {
    exports: exportsObj,
    call: async (name, input = {}) => {
      totalAsync = 0;
      const fn = exportsObj?.[name];
      if (typeof fn !== "function") throw new Error(`未导出方法：${name}`);
      return await fn.call(exportsObj, input, host);
    },
  };
}

async function probeMedia(manifest, playInfo) {
  const playUrl = playInfo?.video_url || playInfo?.streams?.main || playInfo?.video_url_hevc || playInfo?.streams?.hevc || "";
  const inlinePlaylist = typeof playInfo?.playlist === "string" ? playInfo.playlist.trim() : "";
  const isMp4 = !inlinePlaylist && !/\.m3u8(\?|$)/i.test(playUrl) && Boolean(manifest.capabilities?.playback?.mp4);
  const defaultOrigin = (manifest.network?.origins || []).find((o) => !o.includes("*")) || "";
  const headers = playInfo?.headers || {};
  const reqHeaders = {
    "User-Agent": headers["User-Agent"] || "Mozilla/5.0",
    ...(headers.Referer ? { Referer: headers.Referer } : (defaultOrigin ? { Referer: `${defaultOrigin}/` } : {})),
    ...(headers.Origin ? { Origin: headers.Origin } : {}),
  };
  const seenOrigins = new Set();
  const track = (u) => { try { seenOrigins.add(new URL(u).origin); } catch { /* ignore */ } };
  const unlisted = () => [...seenOrigins].filter((o) => !originAllowed(`${o}/`, manifest.network?.mediaOrigins));

  if (isMp4) {
    track(playUrl);
    const r = await fetch(playUrl, { headers: { ...reqHeaders, Range: "bytes=0-1023" } });
    track(r.url);
    const buf = Buffer.from(await r.arrayBuffer());
    return {
      ok: (r.status === 200 || r.status === 206) && buf.length > 0,
      stage: "mp4",
      status: r.status,
      bytes: buf.length,
      unlisted: unlisted(),
    };
  }

  let mediaUrl = playInfo?.playlistBaseUrl || playUrl;
  let mediaText = inlinePlaylist;
  const decryptList = Array.isArray(playInfo?.decrypt) ? playInfo.decrypt : (playInfo?.decrypt ? [playInfo.decrypt] : []);
  const encryptedPlaylist = manifest.media?.hlsUnwrap?.kind === "png-chunk"
    || decryptList.some((d) => d?.kind === "bytes" && (d.target === "playlist" || d.target === "all"));
  if (!mediaText) {
    track(playUrl);
    const r1 = await fetch(playUrl, { headers: reqHeaders });
    track(r1.url);
    const buf1 = Buffer.from(await r1.arrayBuffer());
    mediaUrl = r1.url;
    if (encryptedPlaylist) {
      return {
        ok: r1.ok && buf1.length > 0,
        stage: "wrapped_playlist",
        status: r1.status,
        bytes: buf1.length,
        unlisted: unlisted(),
      };
    }
    mediaText = buf1.toString("utf8");
    if (!r1.ok || !mediaText.includes("#EXTM3U")) {
      return { ok: false, stage: "master", status: r1.status, unlisted: unlisted() };
    }
  } else if (!mediaText.startsWith("#EXTM3U")) {
    return { ok: false, stage: "inline_playlist", status: 0, unlisted: unlisted() };
  }

  const firstLines = mediaText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const sub = firstLines.find((l) => !l.startsWith("#") && /\.m3u8(\?|$)/i.test(l));
  if (sub && mediaUrl) {
    const subUrl = new URL(sub, mediaUrl).toString();
    track(subUrl);
    const r2 = await fetch(subUrl, { headers: reqHeaders });
    track(r2.url);
    const t2 = await r2.text();
    if (!r2.ok || !t2.includes("#EXTM3U")) {
      return { ok: false, stage: "variant", status: r2.status, unlisted: unlisted() };
    }
    mediaUrl = r2.url;
    mediaText = t2;
  }

  const lines = mediaText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const keyLine = lines.find((l) => l.startsWith("#EXT-X-KEY:") && l.includes("URI="));
  if (keyLine && mediaUrl) {
    const km = keyLine.match(/URI="([^"]+)"/);
    if (km) {
      const keyUrl = new URL(km[1], mediaUrl).toString();
      track(keyUrl);
      const rk = await fetch(keyUrl, { headers: reqHeaders });
      track(rk.url);
      if (!rk.ok) return { ok: false, stage: "key", status: rk.status, unlisted: unlisted() };
    }
  }
  const seg = lines.find((l) => !l.startsWith("#"));
  if (!seg || !mediaUrl) return { ok: false, stage: "empty_playlist", status: 200, unlisted: unlisted() };
  const segUrl = new URL(seg, mediaUrl).toString();
  track(segUrl);
  const rs = await fetch(segUrl, { headers: reqHeaders });
  track(rs.url);
  const sb = Buffer.from(await rs.arrayBuffer());
  return {
    ok: (rs.status === 200 || rs.status === 206) && sb.length > 0,
    stage: "segment",
    status: rs.status,
    bytes: sb.length,
    unlisted: unlisted(),
  };
}

function assertPositiveSafeInt(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} 必须是正安全整数，实际为：${JSON.stringify(value)}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }

  const { pkg, entryLabel } = loadTargetPackage(args.target);
  const manifest = pkg.manifest;
  const warnings = [];
  const report = {
    sourceId: manifest.id,
    version: manifest.version,
    checks: {},
    warnings,
  };
  const log = (...parts) => { if (!args.json) console.log(...parts); };

  // 1. Offline schema & syntax preflight
  validateSourcePackage(pkg);
  checkSourceScriptSyntax(pkg.code, entryLabel);
  report.checks.preflight = "ok";
  log(`PASS preflight: ${manifest.id}@${manifest.version}`);

  // 2. QuickJS forbidden API static scan
  const forbidden = scanForbiddenApis(pkg.code);
  if (forbidden.length > 0) {
    const detail = forbidden.map((h) => `  L${h.line}: ${h.name} -> ${h.hint}`).join("\n");
    throw new Error(`检测到 QuickJS 沙箱禁用 API：\n${detail}`);
  }
  report.checks.forbiddenScan = "ok";
  log("PASS quickjs-scan: 0 forbidden globals");

  const isOfflineSource =
    !(manifest.network?.origins?.length) &&
    !(manifest.network?.mediaOrigins?.length) &&
    !(manifest.network?.publishOrigins?.length);

  const storage = new Map();
  const stats = { syncFetchCalls: 0 };
  const sandbox = createStrictSandbox(pkg, entryLabel, storage, stats);

  // 3. init
  if (typeof sandbox.exports?.init === "function") {
    const initRes = await sandbox.call("init", {});
    report.checks.init = initRes ?? { ok: true };
    log("PASS init:", JSON.stringify(initRes));
  }

  // 4. home
  let sampleId = 0;
  let sampleCover = "";
  if (manifest.capabilities?.home) {
    const h1 = await sandbox.call("home", { page: 1, size: 20 });
    if (!Array.isArray(h1?.items) || h1.items.length < 1) {
      throw new Error("home({ page: 1 }) 必须返回至少 1 条条目（否则客户端检测不通过）");
    }
    assertPositiveSafeInt(h1.items[0].id, "home(1).items[0].id");
    sampleId = h1.items[0].id;
    sampleCover = String(h1.items[0].cover || "");
    let dupWithPage1 = 0;
    if ((h1.pagination?.pages || 0) >= 2) {
      const h2 = await sandbox.call("home", { page: 2, size: 20 });
      const ids1 = new Set(h1.items.map((x) => x.id));
      dupWithPage1 = (h2?.items || []).filter((x) => ids1.has(x.id)).length;
      if (dupWithPage1 > 0) warnings.push(`home 第 2 页与第 1 页存在 ${dupWithPage1} 条重复 ID`);
    }
    report.checks.home = { count: h1.items.length, firstId: sampleId, pagination: h1.pagination, dupWithPage1 };
    log(`PASS home: ${h1.items.length} items, first=${sampleId} (${h1.items[0].title}), dupP2=${dupWithPage1}`);
  }

  // 5. search (hit + miss)
  const sr = await sandbox.call("search", { q: args.search, page: 1, size: 10, kind: "video" });
  if (sr?.keyword !== args.search) {
    throw new Error(`search() 必须回传 keyword="${args.search}"，实际为 ${JSON.stringify(sr?.keyword)}`);
  }
  if (!Array.isArray(sr?.items) || !sr?.pagination) {
    throw new Error("search() 必须返回 { keyword, items, pagination }");
  }
  if (!sampleId && sr.items[0]) {
    assertPositiveSafeInt(sr.items[0].id, "search.items[0].id");
    sampleId = sr.items[0].id;
    sampleCover = String(sr.items[0].cover || "");
  }
  const miss = await sandbox.call("search", { q: "__hghubx_no_match_998877__", page: 1, size: 10, kind: "video" });
  const missCount = Array.isArray(miss?.items) ? miss.items.length : -1;
  if (missCount > 0) warnings.push(`冷门乱码词搜索返回了 ${missCount} 条结果，请检查是否泄露了上游兜底热榜`);
  report.checks.search = { query: args.search, hits: sr.items.length, missCount };
  log(`PASS search: "${args.search}" -> ${sr.items.length} hits, miss -> ${missCount}`);

  // 6. Extended capabilities
  if (!args.skipExtended) {
    const cap = manifest.capabilities || {};
    if (cap.catalog?.categories && Array.isArray(manifest.catalog?.channels) && manifest.catalog.channels.length > 0) {
      const ch = manifest.catalog.channels.find((c) => c.kind !== "post") || manifest.catalog.channels[0];
      if (ch && ch.kind !== "post") {
        const firstSort = Array.isArray(ch.sorts) && ch.sorts.length
          ? (typeof ch.sorts[0] === "string" ? ch.sorts[0] : ch.sorts[0].key)
          : null;
        const catRes = await sandbox.call("category", { cate: ch.id, page: 1, size: 10, sort: firstSort, jsonOnly: false });
        if (!Array.isArray(catRes?.items)) throw new Error(`category("${ch.id}") 未返回 items 数组`);
        report.checks.category = { cate: ch.id, count: catRes.items.length };
        log(`PASS category("${ch.id}"): ${catRes.items.length} items`);
      }
    }
    if (cap.catalog?.rankings) {
      const rk = await sandbox.call("rank", { kind: "hot" });
      if (!Array.isArray(rk?.items)) throw new Error("rank({ kind: 'hot' }) 未返回 items 数组");
      if (rk.items[0]) assertPositiveSafeInt(rk.items[0].video_id, "rank.items[0].video_id");
      const sh = await sandbox.call("searchHot", {});
      if (!Array.isArray(sh?.items)) throw new Error("searchHot({}) 未返回 items 数组");
      if (sh.items[0]) assertPositiveSafeInt(sh.items[0].video_id, "searchHot.items[0].video_id");
      report.checks.rankings = { rankCount: rk.items.length, searchHotCount: sh.items.length };
      log(`PASS rankings: rank=${rk.items.length}, searchHot=${sh.items.length}`);
    }
    if (cap.catalog?.tags) {
      const tg = await sandbox.call("tags", {});
      const ht = await sandbox.call("hotTags", {});
      const firstTag = tg?.categories?.[0]?.tags?.[0]?.name || ht?.items?.[0]?.name;
      let tvCount = 0;
      if (firstTag) {
        const tv = await sandbox.call("tagVideos", { tag: firstTag, page: 1, size: 10, sort: null });
        if (!Array.isArray(tv?.items)) throw new Error(`tagVideos("${firstTag}") 未返回 items 数组`);
        tvCount = tv.items.length;
      }
      report.checks.tags = { groups: tg?.categories?.length || 0, hot: ht?.items?.length || 0, sampleTag: firstTag || "", tvCount };
      log(`PASS tags: groups=${tg?.categories?.length || 0}, hot=${ht?.items?.length || 0}, tagVideos("${firstTag || ""}")=${tvCount}`);
    }
    if (cap.catalog?.topics) {
      const tp = await sandbox.call("topics", {});
      if (!Array.isArray(tp?.items)) throw new Error("topics({}) 未返回 items 数组");
      if (tp.items[0]?.slug) {
        const td = await sandbox.call("topic", { slug: tp.items[0].slug, page: 1, size: 10 });
        if (!Array.isArray(td?.videos?.items)) throw new Error("topic() 未返回 videos.items");
      }
      report.checks.topics = { count: tp.items.length };
      log(`PASS topics: ${tp.items.length} items`);
    }
    if (cap.posts) {
      const ps = await sandbox.call("posts", { page: 1, size: 10, sort: null });
      if (!Array.isArray(ps?.items)) throw new Error("posts() 未返回 items 数组");
      if (ps.items[0]) {
        assertPositiveSafeInt(ps.items[0].id, "posts.items[0].id");
        await sandbox.call("post", { id: ps.items[0].id });
      }
      report.checks.posts = { count: ps.items.length };
      log(`PASS posts: ${ps.items.length} items`);
    }
  }

  if (!sampleId) throw new Error("home() 与 search() 均未返回可测试的 sampleId");

  // 7. Cold sandbox direct detail + playback (no shared in-memory state!)
  const coldSandbox = createStrictSandbox(pkg, entryLabel, storage, stats);
  const det = await coldSandbox.call("detail", { id: sampleId });
  if (!det || !Array.isArray(det.episodes) || det.episodes.length < 1) {
    throw new Error("冷沙箱 detail({ id }) 未返回有效 episodes");
  }
  assertPositiveSafeInt(det.episodes[0].ep_num, "detail.episodes[0].ep_num");
  let unknownThrew = false;
  try {
    await coldSandbox.call("detail", { id: 9007199254740001 });
  } catch {
    unknownThrew = true;
  }
  if (!unknownThrew) warnings.push("detail() 传入不存在的 ID 时未抛错（请勿回退列表第 1 条）");
  report.checks.coldDetail = { id: det.id, title: det.title, episodes: det.episodes.length, firstEp: det.episodes[0].ep_num, unknownThrew };
  log(`PASS cold detail: id=${det.id}, episodes=${det.episodes.length}, firstEp=${det.episodes[0].ep_num}`);

  if (!args.skipExtended && manifest.capabilities?.detail?.related) {
    const rel = await coldSandbox.call("related", { id: sampleId });
    if (!Array.isArray(rel?.items)) throw new Error("related({ id }) 未返回 items 数组");
    report.checks.related = { count: rel.items.length };
    log(`PASS related: ${rel.items.length} items`);
  }
  if (!args.skipExtended && manifest.capabilities?.detail?.comments) {
    const cmt = await coldSandbox.call("comments", { id: sampleId, ep: det.episodes[0].ep_num, page: 1, size: 10 });
    if (!Array.isArray(cmt?.items) || !cmt?.pagination) throw new Error("comments() 未返回 { ep, items, pagination }");
    report.checks.comments = { count: cmt.items.length };
    log(`PASS comments: ${cmt.items.length} items`);
  }

  // 8. Cover & playback live media probe
  if (sampleCover && !/^https:\/\//i.test(sampleCover) && !sampleCover.startsWith("data:image/")) {
    throw new Error(`封面 URL 必须是完整 https:// 地址（禁止相对路径或 http://）：${sampleCover}`);
  }
  if (!args.skipMedia && !isOfflineSource) {
    if (/^https:\/\//i.test(sampleCover)) {
      const defaultOrigin = (manifest.network?.origins || []).find((o) => !o.includes("*")) || "";
      const imgHeaders = manifest.media?.imageHeaders || {};
      const rc = await fetch(sampleCover, {
        headers: {
          "User-Agent": imgHeaders["User-Agent"] || "Mozilla/5.0",
          ...(imgHeaders.Referer ? { Referer: imgHeaders.Referer } : (defaultOrigin ? { Referer: `${defaultOrigin}/` } : {})),
        },
      });
      const cb = Buffer.from(await rc.arrayBuffer());
      const inMedia = originAllowed(sampleCover, manifest.network?.mediaOrigins);
      report.checks.coverProbe = { status: rc.status, bytes: cb.length, inMediaOrigins: inMedia };
      if (!rc.ok || cb.length === 0) throw new Error(`封面探活失败：HTTP ${rc.status} (${sampleCover})`);
      if (!inMedia) warnings.push(`封面域名未声明在 manifest.network.mediaOrigins：${new URL(sampleCover).origin}`);
      log(`PASS cover probe: HTTP ${rc.status}, ${cb.length} bytes, inMediaOrigins=${inMedia}`);
    }

    if (manifest.capabilities?.playback?.hls || manifest.capabilities?.playback?.mp4) {
      const pb = await coldSandbox.call("playback", { id: sampleId, ep: det.episodes[0].ep_num });
      const playUrl = pb?.video_url || pb?.streams?.main || pb?.video_url_hevc || pb?.streams?.hevc || "";
      const hasInline = typeof pb?.playlist === "string" && pb.playlist.trim().startsWith("#EXTM3U");
      if (!hasInline && !/^https:\/\//i.test(playUrl)) {
        throw new Error(`playback() 未返回有效的 https:// 地址或内联 playlist：${JSON.stringify(playUrl)}`);
      }
      if (/^\/(hls|seg|img)\b/i.test(playUrl)) {
        throw new Error("playback() 不得返回客户端本地媒体代理前缀（/hls、/seg、/img）");
      }
      const probe = await probeMedia(manifest, pb);
      report.checks.playbackProbe = probe;
      if (!probe.ok) throw new Error(`播放真链探活失败：${JSON.stringify(probe)}`);
      if (probe.unlisted?.length) {
        throw new Error(`以下播放媒体域名未声明在 manifest.network.mediaOrigins：${probe.unlisted.join(", ")}`);
      }
      log(`PASS cold playback: stage=${probe.stage}, HTTP ${probe.status}, ${probe.bytes} bytes`);
    }
  }

  if (stats.syncFetchCalls > 0) {
    warnings.push(`本次共触发 ${stats.syncFetchCalls} 次同步 host.fetch，如存在并发场景建议优先改用 host.fetchAsync`);
  }
  report.storageKeys = storage.size;

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (warnings.length) {
      console.log("\nWARN 建议排查：");
      for (const w of warnings) console.log(`  - ${w}`);
    }
    console.log(`\nALL VERIFY CHECKS PASSED (${manifest.id}@${manifest.version}, storageKeys=${storage.size})`);
  }
}

main().catch((err) => {
  console.error(`verify-source 失败：${err?.message || err}`);
  process.exit(1);
});
