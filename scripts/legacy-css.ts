import type { Plugin } from "vite";
import postcss, { type Plugin as PostcssPlugin } from "postcss";
import presetEnv from "postcss-preset-env";
import { transform } from "lightningcss";
import { readFileSync } from "node:fs";

function findClosingParen(input: string, openIndex: number): number {
  let depth = 1;
  let quote: string | null = null;
  for (let i = openIndex + 1; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts;
}

function parseColorMixStop(raw: string): { color: string; weight: number | null } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const trailing = /^(.*?(?:\)|\s))(\d+(?:\.\d+)?)%$/s.exec(trimmed);
  if (trailing && trailing[1].trim()) {
    return { color: trailing[1].trim(), weight: Number(trailing[2]) };
  }
  const leading = /^(\d+(?:\.\d+)?)%\s+(.+)$/s.exec(trimmed);
  if (leading && leading[2].trim()) {
    return { color: leading[2].trim(), weight: Number(leading[1]) };
  }
  return { color: trimmed, weight: null };
}

function pickColorMixStop(inner: string, prop: string, inGradient: boolean): string | null {
  const parts = splitTopLevelCommas(inner);
  if (parts.length !== 3 || !/^in\s+/i.test(parts[0])) return null;
  const s1 = parseColorMixStop(parts[1]);
  const s2 = parseColorMixStop(parts[2]);
  if (!s1 || !s2) return null;
  const c1 = replaceColorMixInValue(s1.color, prop) ?? s1.color;
  const c2 = replaceColorMixInValue(s2.color, prop) ?? s2.color;
  let w1: number;
  let w2: number;
  if (s1.weight !== null && s2.weight !== null) {
    w1 = s1.weight;
    w2 = s2.weight;
  } else if (s1.weight !== null) {
    w1 = s1.weight;
    w2 = 100 - s1.weight;
  } else if (s2.weight !== null) {
    w2 = s2.weight;
    w1 = 100 - s2.weight;
  } else {
    w1 = 50;
    w2 = 50;
  }
  const pickSecond = w1 < w2;
  const chosen = pickSecond ? c2 : c1;
  const other = pickSecond ? c1 : c2;
  if (chosen.toLowerCase() !== "transparent") return chosen;

  const propLower = prop.toLowerCase();
  if (/^(?:border|outline|stroke|fill|color|text-decoration|column-rule)(?:$|-)/.test(propLower)) {
    return other.toLowerCase() !== "transparent" ? other : chosen;
  }
  if (/^background(?:$|-)/.test(propLower)) {
    return inGradient ? "transparent" : "var(--p-s2)";
  }
  return chosen;
}

export function replaceColorMixInValue(value: string, prop: string): string | null {
  if (!/color-mix\s*\(/i.test(value)) return null;
  const re = /color-mix\s*\(/gi;
  let match: RegExpExecArray | null;
  let cursor = 0;
  let out = "";
  let replaced = false;
  const inGradient = /\bgradient\s*\(/i.test(value);
  while ((match = re.exec(value)) !== null) {
    const start = match.index;
    if (start > 0 && /[\w-]/.test(value[start - 1])) continue;
    const openParen = start + match[0].length - 1;
    const closeParen = findClosingParen(value, openParen);
    if (closeParen === -1) return null;
    const inner = value.slice(openParen + 1, closeParen);
    const replacement = pickColorMixStop(inner, prop, inGradient);
    if (!replacement) return null;
    out += value.slice(cursor, start) + replacement;
    cursor = closeParen + 1;
    re.lastIndex = cursor;
    replaced = true;
  }
  if (!replaced) return null;
  out += value.slice(cursor);
  return out;
}

function isInsideColorMixSupports(node: postcss.ChildNode): boolean {
  let cur: postcss.Container | postcss.Document | undefined = node.parent;
  while (cur) {
    if (cur.type === "atrule") {
      const atRule = cur as postcss.AtRule;
      if (atRule.name.toLowerCase() === "supports" && /color-mix\s*\(/i.test(atRule.params)) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

// Run after CSS collection: cascade-layer priorities must be computed against
// the entire stylesheet, including styles imported by lazy-loaded pages.
export const legacyValueFallbacks: PostcssPlugin = {
  postcssPlugin: "hghubx-legacy-values",
  Once(root) {
    root.walkDecls(declaration => {
      if (/dv[hw]\b/.test(declaration.value)) {
        declaration.cloneBefore({ value: declaration.value.replace(/dv([hw])\b/g, "v$1") });
      }
    });
    // Dynamic colour mixing cannot be statically evaluated when custom properties
    // participate. Pick the dominant stop (avoiding 1:1 accent-on-accent text or
    // transparent borders) inside a @supports not (...) override for old engines.
    root.walkRules(rule => {
      if (isInsideColorMixSupports(rule)) return;
      const clones: postcss.Declaration[] = [];
      rule.each(child => {
        if (child.type !== "decl") return;
        const fallbackValue = replaceColorMixInValue(child.value, child.prop);
        if (fallbackValue !== null) {
          clones.push(child.clone({ value: fallbackValue.replace(/dv([hw])\b/g, "v$1") }));
        }
      });
      if (clones.length > 0) {
        // var() declarations can fail at computed-value time; an earlier
        // declaration alone is not a fallback. Override only on old engines.
        const support = postcss.atRule({ name: "supports", params: "not (color: color-mix(in srgb, red, blue))" });
        const fallback = postcss.rule({ selector: rule.selector });
        fallback.append(clones);
        support.append(fallback);
        rule.after(support);
      }
    });
  },
};

// Minimal Chrome 60 fallbacks for shared startup/agreement markup bundled into TV builds.
// TV-specific flex-gap fallbacks live in `tv.css`, `player.css`, and `search.css`.
const TV_COMPATIBILITY_CSS = [
  "*, *::before, *::after { box-sizing:border-box; }",
  "body { margin:0; }",
  "@supports not (width:min(100%,680px)) {",
  "  .hg-launch-mark { width:132px; height:132px; }",
  "  .hg-launch-wordmark { font-size:32px; }",
  "}",
  "@supports not (aspect-ratio:1) {",
  "  .hg-launch-mark { width:132px; height:132px; }",
  "  @media(max-height:440px) { .hg-launch-mark { width:92px; height:92px; } }",
  "}",
  "html[data-legacy-flex-gap] .hg-agreement-actions { gap:0 !important; }",
  "html[data-legacy-flex-gap] .hg-agreement-check input { margin-right:10px; }",
  "html[data-legacy-flex-gap] .hg-agreement-actions button + button { margin-left:10px; }",
].join("\n");

export type LegacyCssOptions = {
  chrome?: number;
  safari?: number;
  edition?: "standard" | "tv";
};

export function legacyCss(options: LegacyCssOptions = {}): Plugin {
  const chrome = options.chrome ?? 66;
  const safari = options.safari;
  const isTv = options.edition === "tv"
    || (options.edition === undefined && (process.env.VITE_APP_EDITION === "tv" || (chrome <= 60 && safari === undefined)));
  const browsers = safari !== undefined
    ? [`Chrome >= ${chrome}`, `Safari >= ${safari}`]
    : [`Chrome >= ${chrome}`];
  const targets = safari !== undefined
    ? { chrome: chrome << 16, safari: safari << 16 }
    : { chrome: chrome << 16 };
  return {
    name: "hghubx-legacy-css",
    apply: "build",
    enforce: "post",
    async generateBundle(_, bundle) {
      const compatibility = isTv
        ? TV_COMPATIBILITY_CSS
        : readFileSync(new URL("../src/styles/legacy-webview.css", import.meta.url), "utf8");
      for (const asset of Object.values(bundle)) {
        if (asset.type !== "asset" || !asset.fileName.endsWith(".css")) continue;
        const source = typeof asset.source === "string" ? asset.source : Buffer.from(asset.source).toString("utf8");
        const result = await postcss([
          legacyValueFallbacks,
          presetEnv({
            browsers,
            stage: 2,
            features: {
              "cascade-layers": true,
              "nesting-rules": true,
              "custom-properties": false,
              "focus-visible-pseudo-class": false,
              "focus-within-pseudo-class": false,
              "has-pseudo-class": false,
            },
          }),
        ]).process(`${source}\n${compatibility}`, { from: asset.fileName, map: false });
        for (const warning of result.warnings()) this.warn(warning.toString());
        asset.source = transform({
          filename: asset.fileName,
          code: Buffer.from(result.css),
          targets,
          minify: true,
        }).code;
      }
    },
  };
}
