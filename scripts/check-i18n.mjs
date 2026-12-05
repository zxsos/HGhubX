#!/usr/bin/env node
// Extract tr()/N_() UI strings across standard and TV editions and verify official
// i18n/packs/{zh-TW,en}.json syntax and {0}/{1} placeholder parity. Missing keys in
// official packs emit non-blocking advisory warnings only.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
const srcDir = path.join(root, "src");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function extractKeys() {
  const keys = new Set();
  const files = walk(srcDir);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/\b(?:tr|N_)\s*\(/.test(text)) continue;
    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (node.expression.text === "tr" || node.expression.text === "N_") &&
        node.arguments.length >= 1
      ) {
        const first = node.arguments[0];
        if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
          keys.add(first.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...keys].sort();
}

const placeholders = (s) => [...new Set([...s.matchAll(/\{\d+\}/g)].map((m) => m[0]))].sort().join(",");
const inActions = process.env.GITHUB_ACTIONS === "true";

function warnAdvisory(name, message) {
  console.warn(`WARN i18n(${name}): ${message}`);
  if (inActions) {
    console.log(`::warning title=i18n(${name})::${message}`);
  }
}

const keys = extractKeys();
if (process.argv.includes("--dump-keys")) {
  process.stdout.write(JSON.stringify(keys, null, 2) + "\n");
  process.exit(0);
}

const keySet = new Set(keys);
let failed = false;
let totalWarnings = 0;

for (const name of ["zh-TW", "en"]) {
  const rel = path.join("i18n", "packs", `${name}.json`);
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) {
    failed = true;
    console.error(`i18n(${name}): official pack missing: ${rel}`);
    continue;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(full, "utf8"));
  } catch (err) {
    failed = true;
    console.error(`i18n(${name}): invalid JSON in ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    continue;
  }
  if (!parsed || typeof parsed !== "object" || !parsed.messages || typeof parsed.messages !== "object" || Array.isArray(parsed.messages)) {
    failed = true;
    console.error(`i18n(${name}): missing or invalid "messages" object in ${rel}`);
    continue;
  }

  const messages = parsed.messages;
  const msgKeys = Object.keys(messages);
  const invalidValues = [];
  const badPlaceholders = [];
  const missing = [];
  const extra = [];

  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(messages, key)) {
      missing.push(key);
      continue;
    }
    const val = messages[key];
    if (typeof val !== "string" || !val.trim()) {
      invalidValues.push(key);
      continue;
    }
    if (placeholders(key) !== placeholders(val)) {
      badPlaceholders.push(key);
    }
  }
  for (const key of msgKeys) {
    if (!keySet.has(key)) extra.push(key);
  }

  if (invalidValues.length || badPlaceholders.length) {
    failed = true;
    console.error(
      `i18n(${name}): invalid_values=${invalidValues.length}, placeholder_mismatch=${badPlaceholders.length}`,
    );
    if (invalidValues.length) console.error("  invalid value sample:", invalidValues.slice(0, 10));
    if (badPlaceholders.length) console.error("  placeholder mismatch sample:", badPlaceholders.slice(0, 10));
  }
  if (missing.length) {
    totalWarnings += 1;
    const coverage = keys.length ? Math.floor(((keys.length - missing.length) / keys.length) * 100) : 100;
    warnAdvisory(
      name,
      `missing ${missing.length} key(s) (coverage ${coverage}%, runtime falls back to zh-CN); sample: ${missing.slice(0, 8).join(" | ")}`,
    );
  }
  if (extra.length) {
    warnAdvisory(
      name,
      `${extra.length} legacy extra key(s) not referenced in current src/ (kept for older clients); sample: ${extra.slice(0, 5).join(" | ")}`,
    );
  }
}

if (failed) process.exit(1);
console.log(
  `i18n: ok ${keys.length} keys checked against i18n/packs/{zh-TW,en}.json${totalWarnings ? ` (${totalWarnings} advisory warning(s))` : ""}`,
);
