import type {
  I18nInstalledPack,
  I18nLoadedPack,
  I18nRegistryPack,
  I18nRegistrySnapshot,
} from "../api/api";

export const DEFAULT_LOCALE = "zh-CN";
export const BUILTIN_LOCALE = "zh-CN";

export type Locale = string;

export type LocaleMeta = {
  code: string;
  label: string;
  englishName: string;
  htmlLang: string;
  dir: "ltr";
  builtin?: boolean;
  packVersion?: string;
  author?: string;
  coverage?: number;
  sizeBytes?: number;
  tier?: "official" | "community" | string;
};

export type DownloadTaskState = {
  phase: "connecting" | "downloading" | "verifying" | "saving" | "ready" | "error";
  percent: number | null;
  downloaded: number;
  total: number | null;
  error?: string;
};

export type LocaleCatalogState = {
  locale: Locale;
  activeMeta: LocaleMeta;
  installed: LocaleMeta[];
  registry: I18nRegistrySnapshot | null;
  registryStatus: "idle" | "loading" | "ready" | "error";
  registryError: string | null;
  downloads: Record<string, DownloadTaskState>;
  missingSavedLocale: string | null;
  autoRecovering: boolean;
  recommendedLocale: string | null;
};

export type Dictionary = Record<string, string>;

export const BUILTIN_META: LocaleMeta = {
  code: BUILTIN_LOCALE,
  label: "简体中文",
  englishName: "Simplified Chinese",
  htmlLang: "zh-CN",
  dir: "ltr",
  builtin: true,
  coverage: 100,
  tier: "official",
};

/** Offline metadata fallback for official packs (e.g. upgraded users before registry loads). */
const FALLBACK_META: Readonly<Record<string, LocaleMeta>> = {
  "zh-CN": BUILTIN_META,
  "zh-TW": {
    code: "zh-TW",
    label: "繁體中文",
    englishName: "Traditional Chinese",
    htmlLang: "zh-Hant",
    dir: "ltr",
    builtin: false,
    tier: "official",
  },
  en: {
    code: "en",
    label: "English",
    englishName: "English",
    htmlLang: "en",
    dir: "ltr",
    builtin: false,
    tier: "official",
  },
};

const BCP47_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && value.length > 0 && value.length <= 32 && BCP47_RE.test(value);
}

/** Build a null-prototype dictionary so prototype keys can never leak into `tr()`. */
export function toNullProtoDict(raw: Record<string, string> | null | undefined): Dictionary | null {
  if (!raw || typeof raw !== "object") return null;
  const dict: Dictionary = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (typeof v === "string" && v.length > 0) dict[k] = v;
  }
  return dict;
}

export function metaFromRegistryPack(pack: I18nRegistryPack): LocaleMeta {
  return {
    code: pack.locale,
    label: pack.nativeName || pack.locale,
    englishName: pack.name || pack.nativeName || pack.locale,
    htmlLang: isLocale(pack.htmlLang) ? pack.htmlLang : pack.locale,
    dir: "ltr",
    builtin: false,
    packVersion: pack.packVersion,
    author: pack.author,
    coverage: pack.coverage,
    sizeBytes: pack.sizeBytes,
    tier: pack.tier,
  };
}

export function metaFromInstalledPack(
  pack: I18nInstalledPack,
  regByLocale?: Map<string, I18nRegistryPack>,
): LocaleMeta {
  const reg = regByLocale?.get(pack.locale);
  return {
    code: pack.locale,
    label: pack.nativeName || reg?.nativeName || pack.locale,
    englishName: pack.name || reg?.name || pack.nativeName || pack.locale,
    htmlLang: isLocale(pack.htmlLang) ? pack.htmlLang : (reg?.htmlLang || pack.locale),
    dir: "ltr",
    builtin: false,
    packVersion: pack.packVersion,
    author: pack.author,
    coverage: pack.coverage ?? reg?.coverage,
    sizeBytes: pack.sizeBytes,
    tier: pack.tier ?? reg?.tier,
  };
}

export function metaFromLoadedPack(
  pack: I18nLoadedPack,
  installed: readonly LocaleMeta[],
  registry: I18nRegistrySnapshot | null,
): LocaleMeta {
  const existing = installed.find((m) => m.code === pack.locale);
  const reg = registry?.packs.find((p) => p.locale === pack.locale);
  return {
    code: pack.locale,
    label: pack.nativeName || existing?.label || reg?.nativeName || pack.locale,
    englishName: pack.name || existing?.englishName || reg?.name || pack.locale,
    htmlLang: isLocale(pack.htmlLang) ? pack.htmlLang : (existing?.htmlLang || reg?.htmlLang || pack.locale),
    dir: "ltr",
    builtin: false,
    packVersion: pack.packVersion,
    author: pack.author,
    coverage: existing?.coverage ?? reg?.coverage,
    sizeBytes: existing?.sizeBytes ?? reg?.sizeBytes,
    tier: existing?.tier ?? reg?.tier,
  };
}

export function buildInstalledList(
  rawInstalled: readonly I18nInstalledPack[],
  registry: I18nRegistrySnapshot | null,
): LocaleMeta[] {
  const regByLocale = new Map<string, I18nRegistryPack>();
  if (registry?.packs) {
    for (const p of registry.packs) regByLocale.set(p.locale, p);
  }
  const seen = new Set<string>([BUILTIN_LOCALE]);
  const list: LocaleMeta[] = [BUILTIN_META];
  for (const item of rawInstalled) {
    if (!item || !isLocale(item.locale) || seen.has(item.locale)) continue;
    seen.add(item.locale);
    list.push(metaFromInstalledPack(item, regByLocale));
  }
  return list;
}

export function enrichInstalledList(
  installed: readonly LocaleMeta[],
  registry: I18nRegistrySnapshot | null,
): LocaleMeta[] {
  if (!registry?.packs?.length) return installed.length ? [...installed] : [BUILTIN_META];
  const regByLocale = new Map<string, I18nRegistryPack>();
  for (const p of registry.packs) regByLocale.set(p.locale, p);
  return installed.map((item) => {
    if (item.builtin) return BUILTIN_META;
    const reg = regByLocale.get(item.code);
    if (!reg) return item;
    return {
      ...item,
      coverage: item.coverage ?? reg.coverage,
      tier: item.tier ?? reg.tier,
    };
  });
}

export function resolveLocaleMeta(
  code: Locale,
  installed: readonly LocaleMeta[],
  registry: I18nRegistrySnapshot | null,
): LocaleMeta {
  if (code === BUILTIN_LOCALE) return BUILTIN_META;
  const fromInstalled = installed.find((m) => m.code === code);
  if (fromInstalled) return fromInstalled;
  const fromRegistry = registry?.packs.find((p) => p.locale === code);
  if (fromRegistry) return metaFromRegistryPack(fromRegistry);
  const fromFallback = FALLBACK_META[code];
  if (fromFallback) return fromFallback;
  return {
    code,
    label: code,
    englishName: code,
    htmlLang: isLocale(code) ? code : BUILTIN_LOCALE,
    dir: "ltr",
    builtin: false,
  };
}

/** Pick the best same-language-family installed fallback (e.g. zh-HK -> zh-TW, en-GB -> en). */
export function pickFamilyFallbackCode(locale: Locale, installed: readonly LocaleMeta[]): string | null {
  if (locale === BUILTIN_LOCALE) return null;
  const primary = locale.split("-")[0]?.toLowerCase();
  if (!primary) return null;
  const candidates = installed.filter(
    (m) => !m.builtin && m.code !== locale && m.code.split("-")[0]?.toLowerCase() === primary,
  );
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const aBase = a.code.toLowerCase() === primary ? 1 : 0;
    const bBase = b.code.toLowerCase() === primary ? 1 : 0;
    if (aBase !== bBase) return bBase - aBase;
    if (primary === "zh") {
      const aTw = a.code === "zh-TW" || a.htmlLang.toLowerCase() === "zh-hant" ? 1 : 0;
      const bTw = b.code === "zh-TW" || b.htmlLang.toLowerCase() === "zh-hant" ? 1 : 0;
      if (aTw !== bTw) return bTw - aTw;
    }
    const aOff = a.tier === "official" ? 1 : 0;
    const bOff = b.tier === "official" ? 1 : 0;
    if (aOff !== bOff) return bOff - aOff;
    return (b.coverage ?? 0) - (a.coverage ?? 0);
  });
  return candidates[0]?.code ?? null;
}

function isSimplifiedChineseTag(normalized: string): boolean {
  return (
    normalized === "zh" ||
    normalized === "zh-cn" ||
    normalized === "zh-sg" ||
    normalized === "zh-hans" ||
    normalized.startsWith("zh-hans-")
  );
}

function isTraditionalChineseTag(normalized: string): boolean {
  return (
    normalized === "zh-tw" ||
    normalized === "zh-hk" ||
    normalized === "zh-mo" ||
    normalized === "zh-hant" ||
    normalized.startsWith("zh-hant-")
  );
}

/**
 * Match `navigator.languages` / `navigator.language` against installed & registry packs
 * (excluding built-in `zh-CN`) for passive UI recommendation only. Never auto-switches.
 */
export function computeRecommendedLocale(
  installed: readonly LocaleMeta[],
  registry: I18nRegistrySnapshot | null,
): string | null {
  if (typeof navigator === "undefined") return null;
  const rawLangs = Array.isArray(navigator.languages) && navigator.languages.length > 0
    ? navigator.languages
    : navigator.language
      ? [navigator.language]
      : [];
  if (!rawLangs.length) return null;

  const candidateMap = new Map<string, { code: string; htmlLang: string }>();
  for (const m of installed) {
    if (!m.builtin && m.code !== BUILTIN_LOCALE) {
      candidateMap.set(m.code, { code: m.code, htmlLang: m.htmlLang });
    }
  }
  if (registry?.packs) {
    for (const p of registry.packs) {
      if (p.locale !== BUILTIN_LOCALE && !candidateMap.has(p.locale)) {
        candidateMap.set(p.locale, { code: p.locale, htmlLang: p.htmlLang });
      }
    }
  }
  const candidates = [...candidateMap.values()];
  if (!candidates.length) return null;

  for (const raw of rawLangs) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim().replace(/_/g, "-").toLowerCase();
    if (!tag) continue;
    // User's preferred language is already built-in Simplified Chinese: do not recommend another pack.
    if (isSimplifiedChineseTag(tag)) return null;

    // 1. Exact code or htmlLang match.
    const exact = candidates.find(
      (c) => c.code.toLowerCase() === tag || c.htmlLang.toLowerCase() === tag,
    );
    if (exact) return exact.code;

    // 2. Traditional Chinese variants (zh-HK / zh-MO / zh-Hant-*) match zh-TW / zh-Hant.
    if (isTraditionalChineseTag(tag)) {
      const hant = candidates.find(
        (c) => c.code === "zh-TW" || c.htmlLang.toLowerCase().startsWith("zh-hant"),
      );
      if (hant) return hant.code;
      continue;
    }

    // 3. Primary language subtag match (e.g. en-US -> en, ja-JP -> ja, th-TH -> th).
    const primary = tag.split("-")[0];
    if (primary && primary !== "zh") {
      const byPrimary = candidates.find(
        (c) =>
          c.code.toLowerCase() === primary ||
          c.code.split("-")[0]?.toLowerCase() === primary ||
          c.htmlLang.split("-")[0]?.toLowerCase() === primary,
      );
      if (byPrimary) return byPrimary.code;
    }
  }
  return null;
}

export function collectKnownLocaleLabels(
  installed: readonly LocaleMeta[],
  registry: I18nRegistrySnapshot | null,
): string[] {
  const seen = new Set<string>();
  const add = (value?: string) => {
    const s = value?.trim();
    if (s) seen.add(s);
  };
  for (const meta of Object.values(FALLBACK_META)) {
    add(meta.label);
    add(meta.englishName);
  }
  for (const item of installed) {
    add(item.label);
    add(item.englishName);
  }
  if (registry?.packs) {
    for (const pack of registry.packs) {
      add(pack.nativeName);
      add(pack.name);
    }
  }
  return [...seen];
}

export function formatPackSize(bytes?: number | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return "< 1 KB";
}
