import { tr } from "../i18n";

export type ApiErrorCode =
  | "AUTH_401"
  | `HTTP_${number}`
  | "NET_TIMEOUT"
  | "NET_DNS"
  | "NET_PROXY"
  | "NET_TLS"
  | "NET_CONN"
  | "NET_REDIRECT"
  | "SEC_POLICY"
  | "SRC_TIMEOUT"
  | "SRC_UNSUPPORTED"
  | "SRC_PARSE"
  | "SRC_RUNTIME"
  | "APP_ERROR";

export type ClassifiedApiError = {
  code: ApiErrorCode;
  reasonCode: string;
  message: string;
  networkish: boolean;
  status: string | null;
  logSummary: string;
};

const JS_STACK_TAIL = /\s+at\s+[^\n]*(?:\([^)]*\)|eval_script[^\n]*)[\s\S]*$/i;
const ANY_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)'"<>]+/gi;

const HTTP_STATUS_RE = /^(?:视频源执行失败：\s*)?(?:Error:\s*)?HTTP\s+(\d{3})\b/i;
const PROXY_FAIL_RE = /\b(?:proxy|tunnel|socks5?h?|InvalidContentType|corrupt message)\b/i;
const TIMEOUT_FAIL_RE = /\b(?:timed?\s*out|timeout|deadline has elapsed)\b|请求超时|连接超时/i;
const DNS_FAIL_RE = /\b(?:dns error|failed to lookup|name or service not known|nodename nor servname|no such host|temporary failure in name resolution)\b|没有可用的\s*DNS|备用\s*DNS|DNS\s*解析/i;
const TLS_FAIL_RE = /\b(?:tls|ssl|handshake|certificate|webpki|unknown issuer|unexpected eof while reading)\b|证书/i;
const CONN_FAIL_RE = /\b(?:error sending request|error decoding response body|request or response body error|connection refused|connection reset|connection closed|broken pipe|network is unreachable|host is unreachable|channel closed|incomplete message|unexpected end of file|tcp connect error|client error \(connect\)|hyper::Error)\b/i;
const SEC_POLICY_RE = /严格模式下仅允许|禁止访问普通内网|禁止访问本机|禁止访问应用内部协议|禁止\s*HTTPS\s*降级|目标域名未在视频源|目标地址含控制字符|目标只允许不带认证信息的/i;
const CROSS_ORIGIN_REDIRECT_RE = /重定向目标不在/i;
const REDIRECT_FAIL_RE = /重定向次数超|重定向已拒绝|重定向缺少|重定向异常终止/i;
const SRC_TIMEOUT_RE = /视频源脚本执行超时/i;
const SRC_UNSUPPORTED_RE = /当前视频源未实现该方法/i;
const SRC_PARSE_RE = /视频源返回\s*JSON\s*无效|JSON\.parse|Unexpected token|响应体超出上限|HTML\s*文本超出解析上限/i;
const SRC_RUNTIME_RE = /视频源执行失败|加载视频源脚本失败|初始化\s*QuickJS|视频源沙箱线程异常|视频源未导出有效对象|eval_script|\b(?:TypeError|ReferenceError|SyntaxError|RangeError):/i;

/** Append a unified error code to a user-facing reason using locale punctuation. */
export function formatErrorWithCode(reason: string, code: string): string {
  return tr("error.withCode", reason, code);
}

/** Strip JS stacks and embedded URLs so diagnostic logs stay readable and URL-free. */
export function sanitizeErrorForLog(raw: string): string {
  const withoutStack = raw.replace(JS_STACK_TAIL, "").split(/\r?\n/)[0] ?? raw;
  const withoutUrls = withoutStack.replace(ANY_URL, "[url]").replace(/\s+/g, " ").trim();
  return withoutUrls.length > 140 ? `${withoutUrls.slice(0, 140)}…` : withoutUrls;
}

/** Re-translate a persisted error reasonCode into the active locale. */
export function formatApiErrorReason(reasonCode: string): string | null {
  if (reasonCode === "NET_CONN_EMPTY") {
    return formatErrorWithCode(tr("error.requestFailedPleaseCheckYourNetwork"), "NET_CONN");
  }
  if (reasonCode === "AUTH_401") return "401";
  if (reasonCode === "HTTP_429") {
    return tr("error.tooManyRequestsHttp429Please");
  }
  const httpMatch = /^HTTP_(\d{3})$/.exec(reasonCode);
  if (httpMatch) {
    return tr("error.serverRequestFailedHttpRetryLater", httpMatch[1]);
  }
  switch (reasonCode) {
    case "NET_REDIRECT_CROSS_ORIGIN":
      return formatErrorWithCode(tr("error.sourceRedirectedToAnUnauthorized"), "NET_REDIRECT");
    case "SEC_POLICY":
      return formatErrorWithCode(tr("error.requestBlockedBySecurityPolicyCheck"), "SEC_POLICY");
    case "NET_REDIRECT":
      return formatErrorWithCode(tr("error.requestRedirectErrorSwitchLineOr"), "NET_REDIRECT");
    case "NET_PROXY":
      return formatErrorWithCode(tr("error.proxyConnectionFailedCheckProxy"), "NET_PROXY");
    case "NET_TIMEOUT":
      return formatErrorWithCode(tr("error.requestTimedOutCheckYourNetwork"), "NET_TIMEOUT");
    case "NET_DNS":
      return formatErrorWithCode(tr("error.dnsLookupFailedCheckYourNetwork"), "NET_DNS");
    case "NET_TLS":
      return formatErrorWithCode(tr("error.secureConnectionHandshakeFailedCheck"), "NET_TLS");
    case "NET_CONN":
      return formatErrorWithCode(tr("error.networkConnectionFailedCheckYour"), "NET_CONN");
    case "SRC_TIMEOUT":
      return formatErrorWithCode(tr("error.videoSourceScriptTimedOutPlease"), "SRC_TIMEOUT");
    case "SRC_UNSUPPORTED":
      return formatErrorWithCode(tr("app.currentSourceDoesNotSupportThis"), "SRC_UNSUPPORTED");
    case "SRC_PARSE":
      return formatErrorWithCode(tr("error.invalidDataReturnedByVideoSource"), "SRC_PARSE");
    case "SRC_RUNTIME":
      return formatErrorWithCode(tr("error.videoSourceErrorRetryOrUpdate"), "SRC_RUNTIME");
    default:
      return null;
  }
}

/** Classify any Tauri IPC / source sandbox error into a unified code + user-facing reason. */
export function classifyApiError(rawError: unknown): ClassifiedApiError {
  const raw = (
    typeof rawError === "string"
      ? rawError
      : rawError instanceof Error
        ? rawError.message
        : ""
  ).trim();

  if (!raw) {
    return {
      code: "NET_CONN",
      reasonCode: "NET_CONN_EMPTY",
      message: formatApiErrorReason("NET_CONN_EMPTY")!,
      networkish: true,
      status: null,
      logSummary: "empty error",
    };
  }

  const logSummary = sanitizeErrorForLog(raw);
  const sanitized = raw.replace(JS_STACK_TAIL, "").replace(ANY_URL, "[url]");

  if (raw === "401") {
    return { code: "AUTH_401", reasonCode: "AUTH_401", message: "401", networkish: false, status: "401", logSummary: "401" };
  }

  const httpMatch = HTTP_STATUS_RE.exec(sanitized);
  if (httpMatch) {
    const status = httpMatch[1];
    if (status === "401") {
      return { code: "AUTH_401", reasonCode: "AUTH_401", message: "401", networkish: false, status: "401", logSummary: "HTTP 401" };
    }
    const reasonCode = `HTTP_${Number(status)}`;
    const code = reasonCode as ApiErrorCode;
    const message = formatApiErrorReason(reasonCode)
      ?? tr("error.serverRequestFailedHttpRetryLater", status);
    return { code, reasonCode, message, networkish: false, status, logSummary };
  }

  if (SRC_TIMEOUT_RE.test(sanitized)) {
    return {
      code: "SRC_TIMEOUT",
      reasonCode: "SRC_TIMEOUT",
      message: formatApiErrorReason("SRC_TIMEOUT")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (CROSS_ORIGIN_REDIRECT_RE.test(sanitized)) {
    return {
      code: "NET_REDIRECT",
      reasonCode: "NET_REDIRECT_CROSS_ORIGIN",
      message: formatApiErrorReason("NET_REDIRECT_CROSS_ORIGIN")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (SEC_POLICY_RE.test(sanitized)) {
    return {
      code: "SEC_POLICY",
      reasonCode: "SEC_POLICY",
      message: formatApiErrorReason("SEC_POLICY")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (REDIRECT_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_REDIRECT",
      reasonCode: "NET_REDIRECT",
      message: formatApiErrorReason("NET_REDIRECT")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (PROXY_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_PROXY",
      reasonCode: "NET_PROXY",
      message: formatApiErrorReason("NET_PROXY")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }

  if (TIMEOUT_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_TIMEOUT",
      reasonCode: "NET_TIMEOUT",
      message: formatApiErrorReason("NET_TIMEOUT")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }

  if (DNS_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_DNS",
      reasonCode: "NET_DNS",
      message: formatApiErrorReason("NET_DNS")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }

  if (TLS_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_TLS",
      reasonCode: "NET_TLS",
      message: formatApiErrorReason("NET_TLS")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }

  if (CONN_FAIL_RE.test(sanitized)) {
    return {
      code: "NET_CONN",
      reasonCode: "NET_CONN",
      message: formatApiErrorReason("NET_CONN")!,
      networkish: true,
      status: null,
      logSummary,
    };
  }

  if (SRC_UNSUPPORTED_RE.test(sanitized)) {
    return {
      code: "SRC_UNSUPPORTED",
      reasonCode: "SRC_UNSUPPORTED",
      message: formatApiErrorReason("SRC_UNSUPPORTED")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (SRC_PARSE_RE.test(sanitized)) {
    return {
      code: "SRC_PARSE",
      reasonCode: "SRC_PARSE",
      message: formatApiErrorReason("SRC_PARSE")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  if (SRC_RUNTIME_RE.test(sanitized)) {
    return {
      code: "SRC_RUNTIME",
      reasonCode: "SRC_RUNTIME",
      message: formatApiErrorReason("SRC_RUNTIME")!,
      networkish: false,
      status: null,
      logSummary,
    };
  }

  // Pass through explicit Chinese/business messages (e.g. wrong password, all lines down) intact.
  const clean = logSummary || tr("error.requestFailedPleaseCheckYourNetwork");
  return {
    code: "APP_ERROR",
    reasonCode: "APP_ERROR",
    message: clean,
    networkish: false,
    status: null,
    logSummary: clean,
  };
}

const REMOTE_SOURCE_HTTP_RE = /拉取远程视频源失败（HTTP\s+(\d{3})）/;
const SOURCE_HTML_PAGE_ERR = "该链接返回的是网页而非视频源文件，请填写原始文件链接或直接粘贴分享口令";
const EMBEDDED_NET_CODE_RE = /\b(NET_PROXY|NET_TIMEOUT|NET_DNS|NET_TLS|NET_CONN)\b/;

/** Tailor remote source import errors so network failures point to network/proxy instead of lines. */
export function formatSourceImportError(rawError: unknown): { message: string; networkish: boolean } {
  const raw = (
    typeof rawError === "string"
      ? rawError
      : rawError instanceof Error
        ? rawError.message
        : ""
  ).trim();
  if (!raw) return { message: tr("common.failed"), networkish: false };
  if (raw === SOURCE_HTML_PAGE_ERR) {
    return { message: tr("error.thisUrlReturnedAWebPage"), networkish: false };
  }
  const remoteHttp = REMOTE_SOURCE_HTTP_RE.exec(raw);
  if (remoteHttp) {
    return {
      message: tr("error.remoteSourceUrlIsUnreachableHttp", remoteHttp[1]),
      networkish: true,
    };
  }
  const embeddedCode = EMBEDDED_NET_CODE_RE.exec(raw)?.[1] as ApiErrorCode | undefined;
  const code = embeddedCode ?? classifyApiError(raw).code;
  if (code === "NET_PROXY") {
    return {
      message: formatErrorWithCode(tr("error.proxyConnectionErrorWhileFetching"), "NET_PROXY"),
      networkish: true,
    };
  }
  if (code === "NET_TIMEOUT" || code === "NET_DNS" || code === "NET_TLS" || code === "NET_CONN") {
    return {
      message: formatErrorWithCode(
        tr("error.cannotReachTheRemoteSourceUrl"),
        code,
      ),
      networkish: true,
    };
  }
  return { message: raw, networkish: false };
}
