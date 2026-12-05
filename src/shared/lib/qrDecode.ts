export type TvLanTarget = {
  url: string;
  ip: string;
  port: number;
  token: string;
};

export type LanQrTarget = {
  kind: "qr" | "manual";
  ip: string;
  port: number;
  protocolVersion: 1 | 2;
  url?: string;
  token?: string;
  code?: string;
};

type JsQrFn = typeof import("jsqr").default;

type BarcodeDetectorInstance = {
  detect: (source: ImageBitmapSource) => Promise<Array<{ rawValue?: string }>>;
};

type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => BarcodeDetectorInstance;

let jsQrPromise: Promise<JsQrFn> | null = null;
let detectorInstance: BarcodeDetectorInstance | null | false = null;

export function isRfc1918Ipv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^(?:0|[1-9]\d{0,2})$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function parseLanPort(rawPort: string): number | null {
  if (!/^[1-9]\d{3,4}$/.test(rawPort)) return null;
  const port = Number(rawPort);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

/** Validate an ephemeral TV LAN push URL (`http://<rfc1918-ip>:<port>=1024+/?t=<token>`). */
export function parseTvLanTarget(raw: string): TvLanTarget | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" || u.username || u.password) return null;
  if (!isRfc1918Ipv4(u.hostname)) return null;
  const port = parseLanPort(u.port);
  if (port === null) return null;
  const token = u.searchParams.get("t") ?? "";
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(token)) return null;
  return { url: u.toString(), ip: u.hostname, port, token };
}

/**
 * Parse a LAN interconnect target from:
 * - v1 QR URL: `http://<rfc1918>:<port>/?t=<tok>`
 * - v2 QR URL: `http://<rfc1918>:<port>/?t=<tok>&v=2`
 * - Manual `ip:port` (optionally with trailing space/# + 4-digit PIN) or bare `http://<rfc1918>:<port>/`
 * Strictly enforces RFC1918 IPv4 and port >= 1024 (rejects loopback, FakeIP, public IPs, and non-root paths).
 */
export function parseLanQrTarget(raw: string): LanQrTarget | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      return null;
    }
    if (u.protocol !== "http:" || u.username || u.password) return null;
    if (!isRfc1918Ipv4(u.hostname)) return null;
    const port = parseLanPort(u.port);
    if (port === null) return null;
    if (u.pathname && u.pathname !== "/") return null;

    const vParam = u.searchParams.get("v");
    let protocolVersion: 1 | 2;
    if (vParam === "2") protocolVersion = 2;
    else if (vParam === null || vParam === "" || vParam === "1") protocolVersion = 1;
    else return null;

    const hasToken = u.searchParams.has("t");
    if (hasToken) {
      const token = u.searchParams.get("t") ?? "";
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(token)) return null;
      return {
        kind: "qr",
        url: u.toString(),
        ip: u.hostname,
        port,
        token,
        protocolVersion,
      };
    }

    const codeParam = u.searchParams.get("code");
    if (codeParam !== null && !/^\d{4}$/.test(codeParam)) return null;
    for (const key of u.searchParams.keys()) {
      if (key !== "v" && key !== "code") return null;
    }
    return {
      kind: "manual",
      url: u.toString(),
      ip: u.hostname,
      port,
      protocolVersion: vParam === "1" ? 1 : 2,
      ...(codeParam ? { code: codeParam } : {}),
    };
  }

  const manualMatch = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})(?:(?:\s+|#)(\d{4}))?$/.exec(trimmed);
  if (!manualMatch) return null;
  const [, ip, rawPort, code] = manualMatch;
  if (!isRfc1918Ipv4(ip)) return null;
  const port = parseLanPort(rawPort);
  if (port === null) return null;
  return {
    kind: "manual",
    ip,
    port,
    protocolVersion: 2,
    ...(code ? { code } : {}),
  };
}

function getDetector(): BarcodeDetectorInstance | null {
  if (detectorInstance === false) return null;
  if (detectorInstance) return detectorInstance;
  const Ctor = (typeof window !== "undefined"
    ? (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
    : undefined);
  if (!Ctor) {
    detectorInstance = false;
    return null;
  }
  try {
    detectorInstance = new Ctor({ formats: ["qr_code"] });
    return detectorInstance;
  } catch {
    detectorInstance = false;
    return null;
  }
}

export function hasNativeBarcodeDetector(): boolean {
  return getDetector() !== null;
}

async function getJsQr(): Promise<JsQrFn> {
  if (!jsQrPromise) {
    jsQrPromise = import("jsqr").then((mod) => {
      const m = mod as unknown as JsQrFn | { default?: JsQrFn };
      return typeof m === "function" ? m : m.default!;
    });
  }
  return jsQrPromise;
}

async function decodeCanvas(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D): Promise<string | null> {
  const detector = getDetector();
  if (detector) {
    try {
      const hits = await detector.detect(canvas);
      const val = hits.find((h) => h.rawValue)?.rawValue?.trim();
      if (val) return val;
    } catch {
      detectorInstance = false;
    }
  }
  const jsQR = await getJsQr();
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const hit = jsQR(img.data, canvas.width, canvas.height, { inversionAttempts: "attemptBoth" });
  return hit?.data?.trim() || null;
}

export async function decodeQrFromVideo(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
): Promise<string | null> {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
  const detector = getDetector();
  if (detector) {
    try {
      const hits = await detector.detect(video);
      const val = hits.find((h) => h.rawValue)?.rawValue?.trim();
      if (val) return val;
    } catch {
      detectorInstance = false;
    }
  }
  const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
  const w = Math.max(1, Math.round(video.videoWidth * scale));
  const h = Math.max(1, Math.round(video.videoHeight * scale));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, w, h);
  const jsQR = await getJsQr();
  const img = ctx.getImageData(0, 0, w, h);
  const hit = jsQR(img.data, w, h, { inversionAttempts: "attemptBoth" });
  return hit?.data?.trim() || null;
}

function loadImageElement(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("image load failed"));
    };
    img.src = url;
  });
}

export async function decodeQrFromFile(file: File): Promise<string | null> {
  const canvas = document.createElement("canvas");
  let source: ImageBitmap | HTMLImageElement | null = null;
  let width = 0;
  let height = 0;
  try {
    if (typeof createImageBitmap === "function") {
      try {
        const bmp = await createImageBitmap(file);
        source = bmp;
        width = bmp.width;
        height = bmp.height;
      } catch { /* fallback to Image element */ }
    }
    if (!source) {
      const img = await loadImageElement(file);
      source = img;
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
    }
    if (!width || !height) return null;
    const scale = Math.min(1, 1024 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return await decodeCanvas(canvas, ctx);
  } finally {
    if (source && "close" in source && typeof source.close === "function") {
      source.close();
    }
  }
}
