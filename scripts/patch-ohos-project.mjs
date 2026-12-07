#!/usr/bin/env node
/**
 * 在 HarmonyOS CI 执行 `cargo tauri ohos init --ci` 后，为生成的 ArkTS 工程注入原生桥接插件：
 * - `ShareBridgePlugin`（`hghubx.share`）：
 *   1. 使用 `@kit.CoreFileKit` 的 `fileUri.getUriFromPath` 将沙箱路径转为合法的
 *      `file://<bundleName>/...` URI；
 *   2. 优先拉起 `ohos.want.action.sendData`（系统分享/应用选择）；
 *   3. 回退 `ohos.want.action.viewData`（系统打开方式，可继续转发/保存）；
 *   4. 最终回退 `@ohos.file.picker` 的 `DocumentViewPicker.save`（系统原生「另存为」弹窗），
 *      直接把全量日志写入用户选定的公共目录文件，确保一定弹出原生交互弹窗。
 * - `WindowBridgePlugin`（`hghubx.window`）：
 *   1. `set-orientation`：横屏切 `AUTO_ROTATION_LANDSCAPE`，退出横屏先切 `PORTRAIT` 并以单调令牌
 *      在 450ms 后恢复 `AUTO_ROTATION_RESTRICTED`（尊重系统旋转锁）；
 *   2. `set-immersive`：切换主窗口状态栏/导航栏可见性，尽力同步底部手势条 `navigationIndicator`，
 *      并在退出沉浸态时按最近主题色恢复系统栏图标颜色；
 *   3. `set-system-bar-theme`：随生效深浅色同步状态栏/导航栏图标色（`#FFFFFFFF`/`#FF000000`）与
 *      窗口底色（`#FF121212`/`#FFEEECE7`，API 20+ 同步容器底色）；
 *      所有窗口操作均 `try/catch` 兜底，兼容 2in1/PC、悬浮窗与分屏模式。
 * - `EntryAbility.ets` 系统主题初始化：
 *   1. 在 `onCreate` 显式调用 `setColorMode(COLOR_MODE_NOT_SET)`，确保应用层始终跟随系统深浅色；
 *   2. 启动阶段系统栏图标色初始化为 `#FFFFFFFF`，匹配 `#071218` 深色启动遮罩，待启动退场后由前端同步真实主题。
 * - `HapticBridgePlugin`（`hghubx.haptic`）：
 *   经 `@kit.SensorServiceKit` 触发系统触觉反馈，并在 `module.json5` 幂等补齐 `ohos.permission.VIBRATE`。
 * - `MediaBridgePlugin`（`hghubx.media`）：
 *   经 `@kit.AVSessionKit`、`@kit.BackgroundTasksKit`、`@kit.AbilityKit`、`@kit.ImageKit` 与 `@kit.ArkTS`
 *   同步播控中心媒体卡片与音频后台长时任务，通过主线程同步事件回传 `media-action` 指令，
 *   并在 `module.json5` 幂等补齐 `ohos.permission.KEEP_BACKGROUND_RUNNING` 与
 *   `EntryAbility.backgroundModes: ["audioPlayback"]`。
 * - `module.json5` 原生库压缩：
 *   为 `entry_mobile` / `entry_desktop` 统一幂等开启 `"compressNativeLibs": true`，避免 `.so` 以未压缩
 *   `ZIP_STORED` 形态打入 `.hap` 导致安装包体积翻倍（安装时由系统自动解压，多模块保持一致）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const ohosRoot = [
  path.join(process.cwd(), "src-tauri", "gen", "ohos"),
  path.join(process.cwd(), "gen", "ohos"),
  path.join(repoRoot, "src-tauri", "gen", "ohos"),
].find((candidate) => fs.existsSync(candidate));

if (!ohosRoot) {
  console.log("[patch-ohos-project] 跳过：src-tauri/gen/ohos 尚未生成");
  process.exit(0);
}

const SHARE_PLUGIN_ETS = `import {
  AsyncPluginBase,
  BridgeCallContext,
  BridgeContextRequirement,
  BridgeTypedValue,
} from '@ohos-rs/ability';
import Want from '@ohos.app.ability.Want';
import { wantConstant } from '@kit.AbilityKit';
import { fileIo, fileUri } from '@kit.CoreFileKit';
import picker from '@ohos.file.picker';

const SHARE_REQUEST_TYPE = 'hghubx.share.FileRequest';
const SHARE_RESPONSE_TYPE = 'hghubx.share.FileResponse';

interface ShareFileRequest {
  path: string;
  filename: string;
  title: string;
}

class ShareFileResponse {
  readonly outcome: string;
  readonly detail: string;

  constructor(outcome: string, detail: string) {
    this.outcome = outcome;
    this.detail = detail;
  }
}

export class ShareBridgePlugin extends AsyncPluginBase {
  readonly id: string = 'hghubx.share';
  readonly requires: BridgeContextRequirement[] = ['ability'];

  async invokeAsync(
    action: string,
    payload: BridgeTypedValue,
    context: BridgeCallContext,
  ): Promise<BridgeTypedValue> {
    if (action !== 'share-file') {
      throw new Error(\`Unsupported hghubx.share action '\${action}'\`);
    }
    if (payload.typeName !== SHARE_REQUEST_TYPE || typeof payload.value !== 'object') {
      throw new Error(\`hghubx.share.share-file requires bridge type \${SHARE_REQUEST_TYPE}\`);
    }
    const req = payload.value as ShareFileRequest;
    if (typeof req.path !== 'string' || req.path.trim().length === 0) {
      throw new Error('share-file.path must not be empty');
    }
    const filename =
      typeof req.filename === 'string' && req.filename.trim().length > 0
        ? req.filename.trim()
        : 'hghubx-logs.jsonl.txt';
    const uri: string = fileUri.getUriFromPath(req.path);
    const errors: string[] = [];

    // 1) Try implicit sendData share sheet with ability-qualified fileUri
    try {
      const sendWant: Want = {
        action: 'ohos.want.action.sendData',
        uri: uri,
        type: 'text/plain',
        flags: wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION,
      };
      await context.abilityContext.startAbility(sendWant);
      return { typeName: SHARE_RESPONSE_TYPE, value: new ShareFileResponse('shared', uri) };
    } catch (err) {
      errors.push(\`sendData: \${String(err)}\`);
    }

    // 2) Fallback: implicit viewData open-with sheet with proper fileUri
    try {
      const viewWant: Want = {
        action: 'ohos.want.action.viewData',
        uri: uri,
        type: 'text/plain',
        flags: wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION,
      };
      await context.abilityContext.startAbility(viewWant);
      return { typeName: SHARE_RESPONSE_TYPE, value: new ShareFileResponse('shared', uri) };
    } catch (err) {
      errors.push(\`viewData: \${String(err)}\`);
    }

    // 3) Guaranteed native dialog fallback: DocumentViewPicker.save to public storage
    try {
      const saveOptions = new picker.DocumentSaveOptions();
      saveOptions.newFileNames = [filename];
      saveOptions.fileSuffixChoices = ['文本文件|.txt'];
      const documentPicker = new picker.DocumentViewPicker(context.abilityContext);
      const uris: Array<string> = await documentPicker.save(saveOptions);
      if (!uris || uris.length === 0) {
        return { typeName: SHARE_RESPONSE_TYPE, value: new ShareFileResponse('cancelled', '') };
      }
      const destUri: string = uris[0];
      const src = fileIo.openSync(req.path, fileIo.OpenMode.READ_ONLY);
      let dst: fileIo.File;
      try {
        dst = fileIo.openSync(destUri, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
      } catch (_truncErr) {
        dst = fileIo.openSync(destUri, fileIo.OpenMode.READ_WRITE);
      }
      try {
        const chunk = new ArrayBuffer(65536);
        let offset = 0;
        while (true) {
          const n = fileIo.readSync(src.fd, chunk, { offset: offset });
          if (n <= 0) {
            break;
          }
          fileIo.writeSync(dst.fd, chunk, { length: n });
          offset += n;
        }
      } finally {
        fileIo.closeSync(src);
        fileIo.closeSync(dst);
      }
      return { typeName: SHARE_RESPONSE_TYPE, value: new ShareFileResponse('saved', destUri) };
    } catch (err) {
      errors.push(\`savePicker: \${String(err)}\`);
      throw new Error(errors.join(' | '));
    }
  }
}
`;

const SOURCE_BROWSER_SHEET_ETS = `import { ComponentContent, UIContext } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import window from '@ohos.window';

export interface SourceBrowserOpenPayload {
  title: string;
  url: string;
  allowedOrigins: string[];
  backLabel: string;
  reloadLabel: string;
  closeLabel: string;
}

class ParsedHttpsTarget {
  readonly host: string;
  readonly port: number;

  constructor(host: string, port: number) {
    this.host = host;
    this.port = port;
  }
}

function stripTrailingDots(raw: string): string {
  let end: number = raw.length;
  while (end > 0 && raw.charAt(end - 1) === '.') {
    end -= 1;
  }
  return raw.slice(0, end);
}

function parseHttpsTarget(rawUrl: string): ParsedHttpsTarget | null {
  const trimmed: string = rawUrl.trim();
  if (trimmed.length < 9 || trimmed.slice(0, 8).toLowerCase() !== 'https://') {
    return null;
  }
  const rest: string = trimmed.slice(8);
  let authorityEnd: number = rest.length;
  for (let i: number = 0; i < rest.length; i++) {
    const ch: string = rest.charAt(i);
    if (ch === '/' || ch === '?' || ch === '#') {
      authorityEnd = i;
      break;
    }
  }
  const authority: string = rest.slice(0, authorityEnd);
  if (authority.length === 0 || authority.indexOf('@') >= 0) {
    return null;
  }
  if (authority.indexOf('[') >= 0 || authority.indexOf(']') >= 0) {
    return null;
  }
  let hostPart: string = authority;
  let portNum: number = 443;
  const colonIdx: number = authority.indexOf(':');
  if (colonIdx >= 0) {
    if (authority.indexOf(':', colonIdx + 1) >= 0) {
      return null;
    }
    hostPart = authority.slice(0, colonIdx);
    const portStr: string = authority.slice(colonIdx + 1);
    if (portStr.length === 0 || portStr.length > 5) {
      return null;
    }
    for (let i: number = 0; i < portStr.length; i++) {
      const code: number = portStr.charCodeAt(i);
      if (code < 48 || code > 57) {
        return null;
      }
    }
    portNum = Number(portStr);
    if (portNum < 1 || portNum > 65535) {
      return null;
    }
  }
  const cleanHost: string = stripTrailingDots(hostPart.toLowerCase());
  if (cleanHost.length === 0) {
    return null;
  }
  return new ParsedHttpsTarget(cleanHost, portNum);
}

function isBlockedBrowserHost(host: string): boolean {
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'local' ||
    host.endsWith('.local') ||
    host === 'internal' ||
    host.endsWith('.internal') ||
    host === 'home.arpa' ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }
  const parts: string[] = host.split('.');
  if (parts.length === 4) {
    let allDigits: boolean = true;
    const octets: number[] = [0, 0, 0, 0];
    for (let i: number = 0; i < 4; i++) {
      const part: string = parts[i];
      if (part.length === 0 || part.length > 3) {
        allDigits = false;
        break;
      }
      for (let j: number = 0; j < part.length; j++) {
        const c: number = part.charCodeAt(j);
        if (c < 48 || c > 57) {
          allDigits = false;
          break;
        }
      }
      if (!allDigits) {
        break;
      }
      const val: number = Number(part);
      if (val < 0 || val > 255) {
        return true;
      }
      octets[i] = val;
    }
    if (allDigits) {
      if (octets[0] === 198 && (octets[1] === 18 || octets[1] === 19)) {
        return false;
      }
      if (octets[0] === 0 || octets[0] === 10 || octets[0] === 127) {
        return true;
      }
      if (octets[0] === 169 && octets[1] === 254) {
        return true;
      }
      if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) {
        return true;
      }
      if (octets[0] === 192 && octets[1] === 168) {
        return true;
      }
      if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) {
        return true;
      }
      if (octets[0] >= 224) {
        return true;
      }
    }
  }
  return false;
}

function matchesAllowedEntry(target: ParsedHttpsTarget, rawEntry: string): boolean {
  let trimmed: string = rawEntry.trim();
  while (trimmed.endsWith('/')) {
    trimmed = trimmed.slice(0, trimmed.length - 1);
  }
  if (trimmed.length === 0) {
    return false;
  }
  const lowerEntry: string = trimmed.toLowerCase();
  if (lowerEntry.startsWith('https://*.')) {
    if (target.port !== 443) {
      return false;
    }
    const baseDomain: string = stripTrailingDots(lowerEntry.slice(10));
    if (baseDomain.length === 0) {
      return false;
    }
    const suffix: string = '.' + baseDomain;
    if (target.host.length <= suffix.length || !target.host.endsWith(suffix)) {
      return false;
    }
    const sub: string = target.host.slice(0, target.host.length - suffix.length);
    return sub.length > 0 && !sub.startsWith('.') && !sub.endsWith('.');
  }
  const parsedAllowed: ParsedHttpsTarget | null = parseHttpsTarget(trimmed);
  if (parsedAllowed === null) {
    return false;
  }
  return target.host === parsedAllowed.host && target.port === parsedAllowed.port;
}

export function isSourceBrowserUrlAllowed(
  rawUrl: string,
  allowedOrigins: string[],
  isMainFrame: boolean,
): boolean {
  const trimmed: string = rawUrl.trim();
  if (trimmed === 'about:blank') {
    return true;
  }
  const parsed: ParsedHttpsTarget | null = parseHttpsTarget(trimmed);
  if (parsed === null || isBlockedBrowserHost(parsed.host)) {
    return false;
  }
  if (!isMainFrame && parsed.host === 'challenges.cloudflare.com' && parsed.port === 443) {
    return true;
  }
  for (let i: number = 0; i < allowedOrigins.length; i++) {
    if (matchesAllowedEntry(parsed, allowedOrigins[i])) {
      return true;
    }
  }
  return false;
}

class SourceBrowserDialogParams {
  readonly title: string;
  readonly url: string;
  readonly initialHost: string;
  readonly allowedOrigins: string[];
  readonly backLabel: string;
  readonly reloadLabel: string;
  readonly closeLabel: string;
  readonly topInsetPx: number;
  readonly bottomInsetPx: number;
  readonly controller: webview.WebviewController;
  readonly onRequestClose: () => void;
  fsExit: FullScreenExitHandler | null = null;

  constructor(
    title: string,
    url: string,
    initialHost: string,
    allowedOrigins: string[],
    backLabel: string,
    reloadLabel: string,
    closeLabel: string,
    topInsetPx: number,
    bottomInsetPx: number,
    controller: webview.WebviewController,
    onRequestClose: () => void,
  ) {
    this.title = title;
    this.url = url;
    this.initialHost = initialHost;
    this.allowedOrigins = allowedOrigins;
    this.backLabel = backLabel;
    this.reloadLabel = reloadLabel;
    this.closeLabel = closeLabel;
    this.topInsetPx = topInsetPx;
    this.bottomInsetPx = bottomInsetPx;
    this.controller = controller;
    this.onRequestClose = onRequestClose;
  }
}

@Component
struct SourceBrowserModalView {
  params: SourceBrowserDialogParams = new SourceBrowserDialogParams(
    '',
    'about:blank',
    '',
    [],
    'Back',
    'Reload',
    'Close',
    0,
    0,
    new webview.WebviewController(),
    (): void => {},
  );
  @State canBack: boolean = false;
  @State currentHost: string = '';
  @State progressVal: number = 0;
  @State showProgress: boolean = false;
  @State inFullScreen: boolean = false;

  aboutToAppear(): void {
    this.currentHost = this.params.initialHost;
  }

  private refreshNavState(): void {
    try {
      this.canBack = this.params.controller.accessBackward();
    } catch (_err) {
      this.canBack = false;
    }
    try {
      const activeUrl: string = this.params.controller.getUrl();
      const parsed: ParsedHttpsTarget | null = parseHttpsTarget(activeUrl);
      if (parsed !== null && parsed.host.length > 0) {
        this.currentHost = parsed.host;
      }
    } catch (_urlErr) {
      // Ignore transient controller state before first commit.
    }
  }

  build(): void {
    Column() {
      if (!this.inFullScreen) {
        Column() {
          Row() {
            Text('‹ ' + this.params.backLabel)
              .fontSize(14)
              .fontColor('#FFFFFFFF')
              .opacity(this.canBack ? 1.0 : 0.38)
              .padding({ left: 10, right: 10, top: 8, bottom: 8 })
              .onClick((): void => {
                try {
                  if (this.params.controller.accessBackward()) {
                    this.params.controller.backward();
                    this.refreshNavState();
                  }
                } catch (_err) {
                  // Safe no-op.
                }
              })

            Text(this.params.reloadLabel)
              .fontSize(14)
              .fontColor('#FFEBEFF5')
              .padding({ left: 10, right: 10, top: 8, bottom: 8 })
              .onClick((): void => {
                try {
                  this.params.controller.refresh();
                } catch (_err) {
                  // Safe no-op.
                }
              })

            Column({ space: 1 }) {
              Text(this.params.title)
                .fontSize(14)
                .fontWeight(FontWeight.Bold)
                .fontColor('#FFFFFFFF')
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(this.currentHost)
                .fontSize(11)
                .fontColor('#FFAEB6C4')
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
            .layoutWeight(1)
            .alignItems(HorizontalAlign.Center)
            .padding({ left: 8, right: 8 })

            Text(this.params.closeLabel)
              .fontSize(14)
              .fontWeight(FontWeight.Bold)
              .fontColor('#FFFFFFFF')
              .padding({ left: 10, right: 10, top: 8, bottom: 8 })
              .onClick((): void => {
                this.params.onRequestClose();
              })
          }
          .width('100%')
          .height(48)
          .alignItems(VerticalAlign.Center)
          .padding({ left: 6, right: 6 })

          if (this.showProgress) {
            Progress({ value: this.progressVal, total: 100, type: ProgressType.Linear })
              .width('100%')
              .height(2)
              .color('#FF3D8FFA')
              .backgroundColor('#00000000')
          } else {
            Row().width('100%').height(2)
          }
        }
        .width('100%')
        .backgroundColor('#FF171C24')
        .padding({ top: px2vp(this.params.topInsetPx) })
      }

      Web({
        src: this.params.url,
        controller: this.params.controller,
        incognitoMode: true,
      })
        .width('100%')
        .layoutWeight(1)
        .backgroundColor('#FF12141C')
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(false)
        .geolocationAccess(false)
        .multiWindowAccess(false)
        .mediaPlayGestureAccess(false)
        .darkMode(WebDarkMode.Auto)
        .onLoadIntercept((event): boolean => {
          if (!event || !event.data) {
            return false;
          }
          const targetUrl: string = event.data.getRequestUrl();
          const mainFrame: boolean = event.data.isMainFrame();
          return !isSourceBrowserUrlAllowed(targetUrl, this.params.allowedOrigins, mainFrame);
        })
        .onPageEnd((): void => {
          this.refreshNavState();
        })
        .onProgressChange((event): void => {
          if (!event) {
            return;
          }
          this.progressVal = event.newProgress;
          this.showProgress = event.newProgress < 99;
        })
        .onFullScreenEnter((event): void => {
          this.inFullScreen = true;
          if (event && event.handler) {
            this.params.fsExit = event.handler;
          }
        })
        .onFullScreenExit((): void => {
          this.inFullScreen = false;
          this.params.fsExit = null;
        })
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#FF12141C')
    .padding({ bottom: this.inFullScreen ? 0 : px2vp(this.params.bottomInsetPx) })
  }
}

@Builder
function buildSourceBrowserDialog(params: SourceBrowserDialogParams): void {
  SourceBrowserModalView({ params: params })
}

class ActiveSourceBrowserSession {
  readonly uiContext: UIContext;
  readonly content: ComponentContent<SourceBrowserDialogParams>;
  readonly params: SourceBrowserDialogParams;
  closed: boolean = false;

  constructor(
    uiContext: UIContext,
    content: ComponentContent<SourceBrowserDialogParams>,
    params: SourceBrowserDialogParams,
  ) {
    this.uiContext = uiContext;
    this.content = content;
    this.params = params;
  }
}

let activeSession: ActiveSourceBrowserSession | null = null;

export async function closeSourceBrowserModal(): Promise<void> {
  const session: ActiveSourceBrowserSession | null = activeSession;
  activeSession = null;
  if (session === null || session.closed) {
    return;
  }
  session.closed = true;
  if (session.params.fsExit !== null) {
    try {
      session.params.fsExit.exitFullScreen();
    } catch (_fsErr) {
      // Ignore fullscreen exit failure during teardown.
    }
    session.params.fsExit = null;
  }
  try {
    session.params.controller.loadUrl('about:blank');
  } catch (_loadErr) {
    // Ignore controller teardown errors.
  }
  try {
    await session.uiContext.getPromptAction().closeCustomDialog(session.content);
  } catch (_closeErr) {
    // Dialog may already be dismissed.
  }
  try {
    session.content.dispose();
  } catch (_disposeErr) {
    // Ignore dispose errors.
  }
}

export async function openSourceBrowserModal(
  win: window.Window,
  payload: SourceBrowserOpenPayload,
): Promise<boolean> {
  const parsed: ParsedHttpsTarget | null = parseHttpsTarget(payload.url);
  if (
    parsed === null ||
    payload.allowedOrigins.length === 0 ||
    !isSourceBrowserUrlAllowed(payload.url, payload.allowedOrigins, true)
  ) {
    return false;
  }

  await closeSourceBrowserModal();

  let topInsetPx: number = 0;
  let bottomInsetPx: number = 0;
  try {
    const sysAvoid: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
    topInsetPx = sysAvoid.topRect.height;
    bottomInsetPx = sysAvoid.bottomRect.height;
  } catch (_avoidErr) {
    // Best-effort system bar inset read.
  }
  try {
    const navAvoid: window.AvoidArea = win.getWindowAvoidArea(
      window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR,
    );
    if (navAvoid.bottomRect.height > bottomInsetPx) {
      bottomInsetPx = navAvoid.bottomRect.height;
    }
  } catch (_navErr) {
    // Best-effort gesture bar inset read.
  }

  try {
    const uiContext: UIContext = win.getUIContext();
    const controller: webview.WebviewController = new webview.WebviewController();
    const params: SourceBrowserDialogParams = new SourceBrowserDialogParams(
      payload.title,
      payload.url,
      parsed.host,
      payload.allowedOrigins,
      payload.backLabel.length > 0 ? payload.backLabel : 'Back',
      payload.reloadLabel.length > 0 ? payload.reloadLabel : 'Reload',
      payload.closeLabel.length > 0 ? payload.closeLabel : 'Close',
      topInsetPx,
      bottomInsetPx,
      controller,
      (): void => {
        closeSourceBrowserModal();
      },
    );
    const content: ComponentContent<SourceBrowserDialogParams> =
      new ComponentContent<SourceBrowserDialogParams>(
        uiContext,
        wrapBuilder(buildSourceBrowserDialog),
        params,
      );
    const session: ActiveSourceBrowserSession = new ActiveSourceBrowserSession(
      uiContext,
      content,
      params,
    );
    activeSession = session;

    await uiContext.getPromptAction().openCustomDialog(content, {
      alignment: DialogAlignment.Center,
      isModal: true,
      autoCancel: false,
      maskColor: '#CC000000',
      onWillDismiss: (dismissAction: DismissDialogAction): void => {
        if (dismissAction.reason === DismissReason.PRESS_BACK) {
          if (params.fsExit !== null) {
            try {
              params.fsExit.exitFullScreen();
              params.fsExit = null;
              return;
            } catch (_fsErr) {
              params.fsExit = null;
            }
          }
          try {
            if (controller.accessBackward()) {
              controller.backward();
              return;
            }
          } catch (_backErr) {
            // Fall through to close dialog.
          }
        }
        session.closed = true;
        if (activeSession === session) {
          activeSession = null;
        }
        dismissAction.dismiss();
        setTimeout((): void => {
          try {
            content.dispose();
          } catch (_err) {
            // Ignore dispose race.
          }
        }, 120);
      },
    });
    return true;
  } catch (_openErr) {
    await closeSourceBrowserModal();
    return false;
  }
}
`;

const BROWSER_FETCH_SHEET_ETS = `import { ComponentContent, UIContext } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import window from '@ohos.window';

export interface BrowserFetchPayload {
  sourceId: string;
  title: string;
  url: string;
  allowedOrigins: string[];
  cookiesJson: string;
  snapshotScript: string;
  timeoutMs: number;
  waitMs: number;
  autoSettleGraceMs: number;
  interactiveMaxWaitMs: number;
  interactive: boolean;
}

interface ParsedUrl {
  scheme: string;
  host: string;
  port: number;
}

function bfParseUrl(raw: string): ParsedUrl | null {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\\/\\/([^\\/?#\\s]+)/.exec(raw.trim());
  if (m === null) return null;
  const scheme = m[1].toLowerCase();
  const authority = m[2];
  if (authority.includes('@') || authority.includes('[')) return null;
  const idx = authority.lastIndexOf(':');
  let host = authority;
  let port = scheme === 'https' ? 443 : 80;
  if (idx > 0) {
    host = authority.slice(0, idx);
    const p = Number.parseInt(authority.slice(idx + 1), 10);
    if (!Number.isFinite(p) || p <= 0 || p > 65535) return null;
    port = p;
  }
  host = host.toLowerCase().replace(/\\.+$/, '');
  if (host.length === 0) return null;
  return { scheme, host, port };
}

function bfIsBlockedHost(host: string): boolean {
  if (
    host === 'localhost' || host.endsWith('.localhost') ||
    host === 'local' || host.endsWith('.local') ||
    host === 'internal' || host.endsWith('.internal') ||
    host === 'home.arpa' || host.endsWith('.home.arpa') ||
    host.includes(':')
  ) {
    return true;
  }
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((p: string): boolean => /^\\d{1,3}$/.test(p))) {
    const o = parts.map((p: string): number => Number.parseInt(p, 10));
    if (o.some((n: number): boolean => n < 0 || n > 255)) return true;
    if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return false;
    if (o[0] === 0 || o[0] === 10 || o[0] === 127) return true;
    if (o[0] === 169 && o[1] === 254) return true;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
    if (o[0] === 192 && o[1] === 168) return true;
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true;
    if (o[0] >= 224) return true;
  }
  return false;
}

function bfOriginMatches(target: ParsedUrl, entry: string): boolean {
  const trimmed = entry.trim().replace(/\\/+$/, '');
  if (trimmed.length === 0) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('https://*.')) {
    if (target.port !== 443) return false;
    const base = lower.slice(10).replace(/\\.+$/, '');
    if (base.length === 0) return false;
    const suffix = '.' + base;
    if (target.host.length <= suffix.length || !target.host.endsWith(suffix)) return false;
    const sub = target.host.slice(0, target.host.length - suffix.length);
    return sub.length > 0 && !sub.startsWith('.') && !sub.endsWith('.');
  }
  const allowed = bfParseUrl(trimmed);
  if (allowed === null || allowed.scheme !== 'https') return false;
  return target.host === allowed.host && target.port === allowed.port;
}

function bfUrlAllowed(rawUrl: string, allowedOrigins: string[], isMainFrame: boolean): boolean {
  if (rawUrl === 'about:blank') return true;
  const parsed = bfParseUrl(rawUrl);
  if (parsed === null || parsed.scheme !== 'https') return false;
  if (bfIsBlockedHost(parsed.host)) return false;
  if (!isMainFrame && parsed.host === 'challenges.cloudflare.com' && parsed.port === 443) {
    return true;
  }
  for (let i = 0; i < allowedOrigins.length; i++) {
    if (bfOriginMatches(parsed, allowedOrigins[i])) return true;
  }
  return false;
}

function bfLooksLikeChallenge(status: number, title: string, html: string): boolean {
  const t = title.trim().toLowerCase();
  if (
    t.includes('just a moment') || t.includes('attention required') ||
    t.includes('checking your browser') || t.includes('请稍候') ||
    t.includes('安全检查') || t.includes('ddos-guard')
  ) {
    return true;
  }
  const h = html.slice(0, 32768).toLowerCase();
  if (
    h.includes('__cf_chl_opt') || h.includes('cf-browser-verification') ||
    h.includes('cf_chl_prog') || h.includes('cdn-cgi/challenge-platform') ||
    h.includes('challenges.cloudflare.com/turnstile') ||
    h.includes('id="challenge-running"') || h.includes('id="challenge-stage"') ||
    h.includes('id="cf-challenge-running"')
  ) {
    return true;
  }
  if (
    (status === 403 || status === 429 || status === 503) &&
    (h.includes('verify you are human') ||
      h.includes('enable javascript and cookies to continue') ||
      h.includes('cf-turnstile') || h.includes('h-captcha') || h.includes('g-recaptcha'))
  ) {
    return true;
  }
  return false;
}

class BrowserFetchDialogParams {
  title: string;
  url: string;
  allowedOrigins: string[];
  controller: webview.WebviewController;
  visibleInteractive: boolean = false;
  onPageEnd: () => void;
  onHttpError: (status: number) => void;
  onUserClose: () => void;

  constructor(
    title: string,
    url: string,
    allowedOrigins: string[],
    controller: webview.WebviewController,
    onPageEnd: () => void,
    onHttpError: (status: number) => void,
    onUserClose: () => void,
  ) {
    this.title = title;
    this.url = url;
    this.allowedOrigins = allowedOrigins;
    this.controller = controller;
    this.onPageEnd = onPageEnd;
    this.onHttpError = onHttpError;
    this.onUserClose = onUserClose;
  }
}

@Component
struct BrowserFetchDialogView {
  @Prop params: BrowserFetchDialogParams;
  @State interactiveShown: boolean = false;

  build() {
    Column() {
      if (this.params.visibleInteractive) {
        Row() {
          Text(this.params.title)
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .maxLines(1)
            .layoutWeight(1)
            .padding({ left: 12 })
          Button('✕')
            .fontSize(15)
            .fontColor('#FFFFFF')
            .backgroundColor(Color.Transparent)
            .width(40)
            .height(40)
            .onClick((): void => {
              this.params.onUserClose();
            })
        }
        .width('100%')
        .height(48)
        .backgroundColor('#171C24')
        .alignItems(VerticalAlign.Center)
      }

      Web({ src: this.params.url, controller: this.params.controller, incognitoMode: true })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .multiWindowAccess(false)
        .fileAccess(false)
        .geolocationAccess(false)
        .width(this.params.visibleInteractive ? '100%' : 1)
        .height(this.params.visibleInteractive ? '100%' : 1)
        .layoutWeight(this.params.visibleInteractive ? 1 : 0)
        .onLoadIntercept((event): boolean => {
          const reqUrl = event.data.getRequestUrl();
          const isMain = event.data.isMainFrame();
          return !bfUrlAllowed(reqUrl, this.params.allowedOrigins, isMain);
        })
        .onHttpErrorReceive((event): void => {
          if (event && event.request.isMainFrame()) {
            this.params.onHttpError(event.response.getResponseCode());
          }
        })
        .onPageEnd((): void => {
          this.params.onPageEnd();
        })
    }
    .width(this.params.visibleInteractive ? '100%' : 1)
    .height(this.params.visibleInteractive ? '100%' : 1)
    .backgroundColor(this.params.visibleInteractive ? '#12141C' : Color.Transparent)
  }
}

@Builder
function buildBrowserFetchDialog(params: BrowserFetchDialogParams) {
  BrowserFetchDialogView({ params: params })
}

let activeFetchContent: ComponentContent<BrowserFetchDialogParams> | null = null;
let activeFetchUi: UIContext | null = null;

export async function clearOhosBrowserFetch(_sourceId: string): Promise<void> {
  try {
    webview.WebCookieManager.clearAllCookiesSync(true);
  } catch (_err) {
    // Ignore cookie clear error when no incognito store initialized.
  }
  if (activeFetchContent !== null && activeFetchUi !== null) {
    const content = activeFetchContent;
    const ui = activeFetchUi;
    activeFetchContent = null;
    activeFetchUi = null;
    try {
      await ui.getPromptAction().closeCustomDialog(content);
    } catch (_err) {
      // Ignore close race.
    }
    try {
      content.dispose();
    } catch (_err) {
      // Ignore dispose race.
    }
  }
}

function parseCookiePairs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  const parts = raw.split(';');
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i].trim();
    const eq = item.indexOf('=');
    if (eq <= 0) continue;
    const name = item.slice(0, eq).trim();
    const val = item.slice(eq + 1).trim();
    if (name.length > 0 && val.length > 0) {
      out[name] = val;
    }
  }
  return out;
}

export async function runOhosBrowserFetch(
  win: window.Window,
  payload: BrowserFetchPayload,
): Promise<string> {
  if (!bfUrlAllowed(payload.url, payload.allowedOrigins, true)) {
    return JSON.stringify({
      ok: false, status: 0, url: payload.url, html: '', cookies: {}, oversized: false,
      error: 'error.sourceBrowserFetchFailed',
    });
  }

  try {
    const reqCookies = JSON.parse(payload.cookiesJson || '{}') as Record<string, string>;
    const keys = Object.keys(reqCookies);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = reqCookies[k];
      if (typeof v === 'string' && v.length > 0) {
        webview.WebCookieManager.configCookieSync(payload.url, k + '=' + v + '; Path=/; Secure', true);
      }
    }
  } catch (_cookieErr) {
    // Ignore optional pre-set cookie failure.
  }

  return new Promise<string>((resolve): void => {
    let settled = false;
    let lastStatus = 0;
    let loadFinished = false;
    let challengeFirstSeen = 0;
    const startMs = Date.now();
    let deadlineMs = startMs + (payload.timeoutMs || 15000);
    const uiContext: UIContext = win.getUIContext();
    const controller: webview.WebviewController = new webview.WebviewController();
    let timerId: number = -1;
    let content: ComponentContent<BrowserFetchDialogParams> | null = null;

    const finish = (obj: Record<string, Object>): void => {
      if (settled) return;
      settled = true;
      if (timerId >= 0) {
        clearInterval(timerId);
        timerId = -1;
      }
      const c = content;
      content = null;
      if (activeFetchContent === c) {
        activeFetchContent = null;
        activeFetchUi = null;
      }
      if (c !== null) {
        uiContext.getPromptAction().closeCustomDialog(c).catch((): void => {}).finally((): void => {
          try { c.dispose(); } catch (_e) {}
        });
      }
      resolve(JSON.stringify(obj));
    };

    const params = new BrowserFetchDialogParams(
      payload.title,
      payload.url,
      payload.allowedOrigins,
      controller,
      (): void => {
        loadFinished = true;
      },
      (code: number): void => {
        lastStatus = code;
      },
      (): void => {
        finish({
          ok: false, status: 0, url: payload.url, html: '', cookies: {}, oversized: false,
          error: 'error.sourceBrowserFetchCancelled',
        });
      },
    );

    content = new ComponentContent<BrowserFetchDialogParams>(
      uiContext,
      wrapBuilder(buildBrowserFetchDialog),
      params,
    );
    activeFetchContent = content;
    activeFetchUi = uiContext;

    uiContext.getPromptAction().openCustomDialog(content, {
      alignment: DialogAlignment.Center,
      isModal: false,
      autoCancel: false,
      maskColor: Color.Transparent,
      onWillDismiss: (action: DismissDialogAction): void => {
        action.dismiss();
        finish({
          ok: false, status: 0, url: payload.url, html: '', cookies: {}, oversized: false,
          error: 'error.sourceBrowserFetchCancelled',
        });
      },
    }).catch((): void => {
      finish({
        ok: false, status: 0, url: payload.url, html: '', cookies: {}, oversized: false,
        error: 'error.sourceBrowserFetchFailed',
      });
    });

    timerId = setInterval((): void => {
      if (settled) return;
      const now = Date.now();
      if (now >= deadlineMs) {
        finish({
          ok: false, status: lastStatus, url: payload.url, html: '', cookies: {}, oversized: false,
          error: 'error.sourceBrowserFetchTimeout',
        });
        return;
      }
      if (!loadFinished && (now - startMs) < 1500) return;

      controller.runJavaScript(payload.snapshotScript).then((rawRes: string): void => {
        if (settled || !rawRes) return;
        let jsonText = rawRes;
        try {
          const parsedOnce = JSON.parse(rawRes) as Object;
          if (typeof parsedOnce === 'string') {
            jsonText = parsedOnce;
          }
        } catch (_e) {}
        let snap: Record<string, Object>;
        try {
          snap = JSON.parse(jsonText) as Record<string, Object>;
        } catch (_e) {
          return;
        }
        const oversized = snap['oversized'] === true;
        const urlStr = typeof snap['url'] === 'string' ? snap['url'] as string : '';
        const title = typeof snap['title'] === 'string' ? snap['title'] as string : '';
        const ready = typeof snap['readyState'] === 'string' ? snap['readyState'] as string : '';
        const html = typeof snap['html'] === 'string' ? snap['html'] as string : '';
        const selectorFound = snap['selectorFound'] === true;

        if (oversized) {
          finish({
            ok: false, status: lastStatus > 0 ? lastStatus : 200, url: urlStr, html: '', cookies: {}, oversized: true,
          });
          return;
        }
        if (!urlStr || urlStr === 'about:blank') return;
        if (ready !== 'complete' && ready !== 'interactive') return;

        if (bfLooksLikeChallenge(lastStatus, title, html)) {
          if (challengeFirstSeen === 0) {
            challengeFirstSeen = Date.now();
          } else if (!params.visibleInteractive && (Date.now() - challengeFirstSeen) >= (payload.autoSettleGraceMs || 2500)) {
            if (!payload.interactive) {
              finish({
                ok: false, status: lastStatus, url: urlStr, html: '', cookies: {}, oversized: false,
                error: 'error.sourceBrowserFetchTimeout',
              });
              return;
            }
            params.visibleInteractive = true;
            deadlineMs = Date.now() + (payload.interactiveMaxWaitMs || 90000);
            if (content !== null) {
              content.update(params);
            }
          }
          return;
        }

        if (!selectorFound) return;

        let cookies: Record<string, string> = {};
        try {
          const rawCookie = webview.WebCookieManager.fetchCookieSync(urlStr, true);
          cookies = parseCookiePairs(rawCookie);
        } catch (_ce) {}

        finish({
          ok: true,
          status: lastStatus > 0 ? lastStatus : 200,
          url: urlStr,
          html: html,
          cookies: cookies,
          oversized: false,
        });
      }).catch((): void => {});
    }, 450);
  });
}
`;

const WINDOW_PLUGIN_ETS = `import {
  AsyncPluginBase,
  BridgeCallContext,
  BridgeContextRequirement,
  BridgeTypedValue,
} from '@ohos-rs/ability';
import window from '@ohos.window';
import { deviceInfo } from '@kit.BasicServicesKit';
import {
  closeSourceBrowserModal,
  openSourceBrowserModal,
  SourceBrowserOpenPayload,
} from './SourceBrowserSheet';
import {
  BrowserFetchPayload,
  clearOhosBrowserFetch,
  runOhosBrowserFetch,
} from './BrowserFetchSheet';

const ORIENTATION_REQUEST_TYPE = 'hghubx.window.OrientationRequest';
const IMMERSIVE_REQUEST_TYPE = 'hghubx.window.ImmersiveRequest';
const SYSTEM_BAR_THEME_REQUEST_TYPE = 'hghubx.window.SystemBarThemeRequest';
const SOURCE_BROWSER_OPEN_REQUEST_TYPE = 'hghubx.window.SourceBrowserOpenRequest';
const SOURCE_BROWSER_CLOSE_REQUEST_TYPE = 'hghubx.window.SourceBrowserCloseRequest';
const BROWSER_FETCH_REQUEST_TYPE = 'hghubx.window.BrowserFetchRequest';
const BROWSER_FETCH_RESPONSE_TYPE = 'hghubx.window.BrowserFetchResponse';
const BROWSER_FETCH_CLEAR_REQUEST_TYPE = 'hghubx.window.BrowserFetchClearRequest';
const WINDOW_ACK_TYPE = 'hghubx.window.AckResponse';

interface OrientationRequest {
  landscape: boolean;
}

interface ImmersiveRequest {
  enabled: boolean;
}

interface SystemBarThemeRequest {
  dark: boolean;
}

interface SourceBrowserCloseRequest {
  close: boolean;
}

class WindowAckResponse {
  readonly ok: boolean;

  constructor(ok: boolean) {
    this.ok = ok;
  }
}

interface BrowserFetchClearRequest {
  sourceId: string;
}

class BrowserFetchResponse {
  readonly resultJson: string;

  constructor(resultJson: string) {
    this.resultJson = resultJson;
  }
}

export class WindowBridgePlugin extends AsyncPluginBase {
  readonly id: string = 'hghubx.window';
  readonly requires: BridgeContextRequirement[] = ['ability'];
  private orientationToken: number = 0;
  private immersiveToken: number = 0;
  private themeToken: number = 0;
  private lastBarDark: boolean | undefined = undefined;
  private restoreTimer: number | undefined = undefined;

  private clearRestoreTimer(): void {
    if (this.restoreTimer !== undefined) {
      clearTimeout(this.restoreTimer);
      this.restoreTimer = undefined;
    }
  }

  private async restoreAutoRotation(token: number, context: BridgeCallContext): Promise<void> {
    try {
      const currentWin = await window.getLastWindow(context.abilityContext);
      if (token !== this.orientationToken) {
        return;
      }
      await currentWin.setPreferredOrientation(window.Orientation.AUTO_ROTATION_RESTRICTED);
    } catch (_err) {
      // HarmonyOS PC / floating / split-screen windows may reject orientation requests.
    }
  }

  private async applySystemBarColors(win: window.Window, dark: boolean): Promise<boolean> {
    const contentColor: string = dark ? '#FFFFFFFF' : '#FF000000';
    const bgColor: string = dark ? '#FF121212' : '#FFEEECE7';
    let applied: boolean = false;
    try {
      await win.setWindowSystemBarProperties({
        statusBarColor: '#00000000',
        statusBarContentColor: contentColor,
        navigationBarColor: '#00000000',
        navigationBarContentColor: contentColor,
      });
      applied = true;
    } catch (_barErr) {
      // HarmonyOS PC / floating / split-screen windows may reject system bar updates.
    }
    try {
      await win.setWindowBackgroundColor(bgColor);
      if (deviceInfo.sdkApiVersion >= 20) {
        try {
          await win.setWindowContainerColor(bgColor, bgColor);
        } catch (_containerErr) {
          // Expected on non-2in1 devices or older runtimes.
        }
      }
      applied = true;
    } catch (_bgErr) {
      // Best-effort window background update.
    }
    return applied;
  }

  async invokeAsync(
    action: string,
    payload: BridgeTypedValue,
    context: BridgeCallContext,
  ): Promise<BridgeTypedValue> {
    if (action === 'set-orientation') {
      if (
        payload.typeName !== ORIENTATION_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.set-orientation requires bridge type \${ORIENTATION_REQUEST_TYPE}\`);
      }
      const req = payload.value as OrientationRequest;
      const landscape: boolean = req.landscape === true;
      const token = ++this.orientationToken;
      this.clearRestoreTimer();
      try {
        const win = await window.getLastWindow(context.abilityContext);
        if (token !== this.orientationToken) {
          return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
        }
        if (landscape) {
          await win.setPreferredOrientation(window.Orientation.AUTO_ROTATION_LANDSCAPE);
        } else {
          await win.setPreferredOrientation(window.Orientation.PORTRAIT);
          if (token === this.orientationToken) {
            this.restoreTimer = setTimeout(() => {
              this.restoreTimer = undefined;
              if (token !== this.orientationToken) {
                return;
              }
              this.restoreAutoRotation(token, context);
            }, 450);
          }
        }
      } catch (_err) {
        // HarmonyOS PC / floating / split-screen windows may reject orientation requests with BusinessError.
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
      return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
    }

    if (action === 'set-immersive') {
      if (
        payload.typeName !== IMMERSIVE_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.set-immersive requires bridge type \${IMMERSIVE_REQUEST_TYPE}\`);
      }
      const req = payload.value as ImmersiveRequest;
      const enabled: boolean = req.enabled === true;
      const token = ++this.immersiveToken;
      try {
        const win = await window.getLastWindow(context.abilityContext);
        if (token !== this.immersiveToken) {
          return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
        }
        if (enabled) {
          await win.setWindowSystemBarEnable([]);
        } else {
          await win.setWindowSystemBarEnable(['status', 'navigation']);
        }
        if (token !== this.immersiveToken) {
          return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
        }
        try {
          await win.setSpecificSystemBarEnabled('navigationIndicator', !enabled);
        } catch (_indicatorErr) {
          // Best-effort gesture indicator toggle; safe no-op on 2in1/PC or split-screen.
        }
        if (!enabled && this.lastBarDark !== undefined && token === this.immersiveToken) {
          try {
            const contentColor: string = this.lastBarDark ? '#FFFFFFFF' : '#FF000000';
            await win.setWindowSystemBarProperties({
              statusBarColor: '#00000000',
              statusBarContentColor: contentColor,
              navigationBarColor: '#00000000',
              navigationBarContentColor: contentColor,
            });
          } catch (_reapplyErr) {
            // Best-effort restore after leaving immersive playback.
          }
        }
      } catch (_err) {
        // HarmonyOS PC / floating / split-screen windows may reject system bar updates with BusinessError.
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
      return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
    }

    if (action === 'set-system-bar-theme') {
      if (
        payload.typeName !== SYSTEM_BAR_THEME_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.set-system-bar-theme requires bridge type \${SYSTEM_BAR_THEME_REQUEST_TYPE}\`);
      }
      const req = payload.value as SystemBarThemeRequest;
      const dark: boolean = req.dark === true;
      this.lastBarDark = dark;
      const token = ++this.themeToken;
      try {
        const win = await window.getLastWindow(context.abilityContext);
        if (token !== this.themeToken) {
          return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
        }
        const applied = await this.applySystemBarColors(win, dark);
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(applied) };
      } catch (_err) {
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
    }

    if (action === 'open-source-browser') {
      if (
        payload.typeName !== SOURCE_BROWSER_OPEN_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.open-source-browser requires bridge type \${SOURCE_BROWSER_OPEN_REQUEST_TYPE}\`);
      }
      const req = payload.value as SourceBrowserOpenPayload;
      try {
        const win = await window.getLastWindow(context.abilityContext);
        const opened: boolean = await openSourceBrowserModal(win, req);
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(opened) };
      } catch (_err) {
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
    }

    if (action === 'close-source-browser') {
      if (
        payload.typeName !== SOURCE_BROWSER_CLOSE_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.close-source-browser requires bridge type \${SOURCE_BROWSER_CLOSE_REQUEST_TYPE}\`);
      }
      const _req = payload.value as SourceBrowserCloseRequest;
      try {
        await closeSourceBrowserModal();
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
      } catch (_err) {
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
    }

    if (action === 'browser-fetch') {
      if (
        payload.typeName !== BROWSER_FETCH_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.browser-fetch requires bridge type \${BROWSER_FETCH_REQUEST_TYPE}\`);
      }
      const req = payload.value as BrowserFetchPayload;
      try {
        const win = await window.getLastWindow(context.abilityContext);
        const resultJson: string = await runOhosBrowserFetch(win, req);
        return { typeName: BROWSER_FETCH_RESPONSE_TYPE, value: new BrowserFetchResponse(resultJson) };
      } catch (_err) {
        const fallback = JSON.stringify({
          ok: false, status: 0, url: req.url, html: '', cookies: {}, oversized: false,
          error: 'error.sourceBrowserFetchFailed',
        });
        return { typeName: BROWSER_FETCH_RESPONSE_TYPE, value: new BrowserFetchResponse(fallback) };
      }
    }

    if (action === 'clear-browser-fetch') {
      if (
        payload.typeName !== BROWSER_FETCH_CLEAR_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.clear-browser-fetch requires bridge type \${BROWSER_FETCH_CLEAR_REQUEST_TYPE}\`);
      }
      const req = payload.value as BrowserFetchClearRequest;
      try {
        await clearOhosBrowserFetch(req.sourceId || '');
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
      } catch (_err) {
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
    }

    throw new Error(\`Unsupported hghubx.window action '\${action}'\`);
  }
}
`;

const HAPTIC_PLUGIN_ETS = `import {
  AsyncPluginBase,
  BridgeCallContext,
  BridgeContextRequirement,
  BridgeTypedValue,
} from '@ohos-rs/ability';
import { vibrator } from '@kit.SensorServiceKit';

const HAPTIC_REQUEST_TYPE = 'hghubx.haptic.Request';
const HAPTIC_RESPONSE_TYPE = 'hghubx.haptic.Response';

interface HapticRequest {
  kind: string;
  level: string;
  durationMs: number;
  amplitude: number;
}

class HapticResponse {
  readonly ok: boolean;

  constructor(ok: boolean) {
    this.ok = ok;
  }
}

function pickPresetEffect(kind: string, level: string): string {
  if (kind === 'tick') {
    return level === 'strong' ? 'haptic.effect.sharp' : 'haptic.effect.soft';
  }
  if (kind === 'heavy' || level === 'strong') {
    return 'haptic.effect.hard';
  }
  if (kind === 'medium' || level === 'medium') {
    return 'haptic.effect.sharp';
  }
  return 'haptic.effect.soft';
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

export class HapticBridgePlugin extends AsyncPluginBase {
  readonly id: string = 'hghubx.haptic';
  readonly requires: BridgeContextRequirement[] = ['ability'];
  private readonly effectSupport: Map<string, boolean> = new Map();

  async invokeAsync(
    action: string,
    payload: BridgeTypedValue,
    context: BridgeCallContext,
  ): Promise<BridgeTypedValue> {
    if (!context.isActive()) {
      return { typeName: HAPTIC_RESPONSE_TYPE, value: new HapticResponse(false) };
    }
    if (action !== 'vibrate') {
      throw new Error(\`Unsupported hghubx.haptic action '\${action}'\`);
    }
    if (
      payload.typeName !== HAPTIC_REQUEST_TYPE ||
      payload.value === null ||
      typeof payload.value !== 'object'
    ) {
      throw new Error(\`hghubx.haptic.vibrate requires bridge type \${HAPTIC_REQUEST_TYPE}\`);
    }
    const req = payload.value as HapticRequest;
    const kind = typeof req.kind === 'string' ? req.kind : 'tap';
    const level = typeof req.level === 'string' ? req.level : 'medium';
    const durationMs = clampInt(req.durationMs, 1, 80, 12);
    const amplitude = clampInt(req.amplitude, 1, 255, 128);
    const intensity = clampInt((amplitude * 100) / 255, 1, 100, 50);
    const effectId = pickPresetEffect(kind, level);
    const attr: vibrator.VibrateAttribute = {
      id: 0,
      usage: 'touch',
    };

    try {
      let supported = this.effectSupport.get(effectId);
      if (supported === undefined) {
        try {
          supported = await vibrator.isSupportEffect(effectId);
        } catch (_supportErr) {
          supported = false;
        }
        this.effectSupport.set(effectId, supported);
      }
      if (supported) {
        const preset: vibrator.VibratePreset = {
          type: 'preset',
          effectId: effectId,
          count: 1,
          intensity: intensity,
        };
        await vibrator.startVibration(preset, attr);
        return { typeName: HAPTIC_RESPONSE_TYPE, value: new HapticResponse(true) };
      }
    } catch (_presetErr) {
      // Fall back to duration-based vibration below.
    }

    try {
      const timed: vibrator.VibrateTime = {
        type: 'time',
        duration: durationMs,
      };
      await vibrator.startVibration(timed, attr);
      return { typeName: HAPTIC_RESPONSE_TYPE, value: new HapticResponse(true) };
    } catch (_timeErr) {
      return { typeName: HAPTIC_RESPONSE_TYPE, value: new HapticResponse(false) };
    }
  }
}
`;

const MEDIA_PLUGIN_ETS = `import {
  AsyncPluginBase,
  BridgeCallContext,
  BridgeContextRequirement,
  BridgePluginContext,
  BridgePluginHookContext,
  BridgeTypedValue,
} from '@ohos-rs/ability';
import Want from '@ohos.app.ability.Want';
import common from '@ohos.app.ability.common';
import { ApplicationStateChangeCallback, wantAgent, WantAgent } from '@kit.AbilityKit';
import { avSession } from '@kit.AVSessionKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { image } from '@kit.ImageKit';
import { util } from '@kit.ArkTS';

const MEDIA_SYNC_REQUEST_TYPE = 'hghubx.media.SyncRequest';
const MEDIA_CLEAR_REQUEST_TYPE = 'hghubx.media.ClearRequest';
const MEDIA_ACTION_EVENT_TYPE = 'hghubx.media.ActionEvent';
const MEDIA_ACK_TYPE = 'hghubx.media.AckResponse';
const MAX_ARTWORK_BASE64_CHARS = 180000;
const BG_PAUSE_GRACE_MS = 4000;
const PAUSE_DEACTIVATE_GRACE_MS = 10000;

interface MediaSyncRequest {
  title: string;
  artist: string;
  album: string;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  playbackRate: number;
  canPrev: boolean;
  canNext: boolean;
  backgroundPlay: boolean;
  artworkKey: string;
  artworkBase64?: string;
}

class MediaAckResponse {
  readonly ok: boolean;

  constructor(ok: boolean) {
    this.ok = ok;
  }
}

class MediaActionEvent {
  readonly action: string;
  readonly positionMs?: number;
  readonly deltaMs?: number;

  constructor(action: string, positionMs?: number, deltaMs?: number) {
    this.action = action;
    if (positionMs !== undefined) {
      this.positionMs = positionMs;
    }
    if (deltaMs !== undefined) {
      this.deltaMs = deltaMs;
    }
  }
}

function clampNonNegMs(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

function clampPlaybackRate(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 1.0;
  }
  return Math.max(0.0625, Math.min(16.0, value));
}

export class MediaBridgePlugin extends AsyncPluginBase {
  readonly id: string = 'hghubx.media';
  readonly requires: BridgeContextRequirement[] = ['ability'];

  private session: avSession.AVSession | null = null;
  private sessionActivated: boolean = false;
  private prevBound: boolean = false;
  private nextBound: boolean = false;
  private seekBound: boolean = false;
  private bgRunning: boolean = false;
  private bgStarting: boolean = false;
  private bgStopTimer: number | undefined = undefined;
  private sessionDeactivateTimer: number | undefined = undefined;
  private pauseDeactivateGen: number = 0;
  private inBackground: boolean = false;
  private appStateCallback: ApplicationStateChangeCallback | null = null;
  private registeredAppContext: common.ApplicationContext | null = null;
  private lastAbilityContext: common.UIAbilityContext | null = null;
  private lastBackgroundPlay: boolean = false;
  private lastPlaying: boolean = false;
  private assetSeq: number = 0;
  private lastMetaDigest: string = '';
  private cachedArtworkKey: string = '';
  private cachedPixelMap: image.PixelMap | null = null;
  private pendingArtworkKey: string = '';
  private pendingArtworkBase64: string | undefined = undefined;
  private opToken: number = 0;
  private disposed: boolean = false;
  private queue: Promise<void> = Promise.resolve();

  private readonly handlePlay: () => void = (): void => {
    this.emitAction('play');
  };

  private readonly handlePause: () => void = (): void => {
    this.emitAction('pause');
  };

  private readonly handleStop: () => void = (): void => {
    this.emitAction('stop');
  };

  private readonly handleNext: () => void = (): void => {
    this.emitAction('next');
  };

  private readonly handlePrev: () => void = (): void => {
    this.emitAction('prev');
  };

  private readonly handleSeek: (time: number) => void = (time: number): void => {
    if (typeof time === 'number' && Number.isFinite(time) && time >= 0) {
      this.emitAction('seekTo', Math.round(time));
    }
  };

  private emitAction(action: string, positionMs?: number, deltaMs?: number): void {
    if (this.disposed) {
      return;
    }
    try {
      const pluginContext: BridgePluginContext = this.getContext();
      if (!pluginContext.isActive()) {
        return;
      }
      const event = new MediaActionEvent(action, positionMs, deltaMs);
      pluginContext.invokeNativeSync(
        'media-action',
        MEDIA_ACTION_EVENT_TYPE,
        MEDIA_ACK_TYPE,
        event as ESObject,
      );
    } catch (_err) {
      // Ignore callbacks delivered while the bridge session is inactive or closing.
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next: Promise<void> = this.queue.then(
      async (): Promise<void> => {
        await task();
      },
      async (): Promise<void> => {
        await task();
      },
    );
    this.queue = next.catch((): void => {
      // Keep serial queue alive after any unexpected failure.
    });
    return next;
  }

  private clearBgStopTimer(): void {
    if (this.bgStopTimer !== undefined) {
      clearTimeout(this.bgStopTimer);
      this.bgStopTimer = undefined;
    }
  }

  private clearSessionDeactivateTimer(): void {
    this.pauseDeactivateGen += 1;
    if (this.sessionDeactivateTimer !== undefined) {
      clearTimeout(this.sessionDeactivateTimer);
      this.sessionDeactivateTimer = undefined;
    }
  }

  private shouldHoldBackgroundTask(): boolean {
    return (
      !this.disposed &&
      this.lastBackgroundPlay &&
      this.lastPlaying &&
      (this.inBackground || this.appStateCallback === null)
    );
  }

  private ensureAppStateListener(abilityContext: common.UIAbilityContext): void {
    this.lastAbilityContext = abilityContext;
    if (this.appStateCallback !== null) {
      return;
    }
    try {
      const appCtx: common.ApplicationContext = abilityContext.getApplicationContext();
      const cb: ApplicationStateChangeCallback = {
        onApplicationForeground: (): void => {
          this.inBackground = false;
          this.clearBgStopTimer();
          const ctx: common.UIAbilityContext | null = this.lastAbilityContext;
          if (!this.disposed && (this.bgRunning || this.bgStarting) && ctx !== null) {
            void this.enqueue(async (): Promise<void> => {
              if (!this.disposed && !this.inBackground) {
                await this.stopBackgroundTask(ctx);
              }
            });
          }
        },
        onApplicationBackground: (): void => {
          this.inBackground = true;
          const ctx: common.UIAbilityContext | null = this.lastAbilityContext;
          if (!this.disposed && this.lastBackgroundPlay && this.lastPlaying && ctx !== null) {
            void this.enqueue(async (): Promise<void> => {
              if (!this.disposed && this.inBackground && this.lastBackgroundPlay && this.lastPlaying) {
                await this.startBackgroundTask(ctx);
              }
            });
          }
        },
      };
      appCtx.on('applicationStateChange', cb);
      this.appStateCallback = cb;
      this.registeredAppContext = appCtx;
    } catch (_err) {
      // Restricted runtime without applicationStateChange; fall back to direct sync gating.
      this.appStateCallback = null;
      this.registeredAppContext = null;
    }
  }

  private unregisterAppStateListener(): void {
    const appCtx: common.ApplicationContext | null = this.registeredAppContext;
    const cb: ApplicationStateChangeCallback | null = this.appStateCallback;
    this.registeredAppContext = null;
    this.appStateCallback = null;
    if (appCtx !== null && cb !== null) {
      try {
        appCtx.off('applicationStateChange', cb);
      } catch (_err) {
        // Ignore unregistration failures during teardown.
      }
    }
  }

  private async buildLaunchWantAgent(
    abilityContext: common.UIAbilityContext,
  ): Promise<WantAgent | null> {
    try {
      const bundleName: string = abilityContext.abilityInfo.bundleName;
      const abilityName: string = abilityContext.abilityInfo.name;
      if (bundleName.length === 0 || abilityName.length === 0) {
        return null;
      }
      const launchWant: Want = {
        bundleName: bundleName,
        abilityName: abilityName,
      };
      const info: wantAgent.WantAgentInfo = {
        wants: [launchWant],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
      };
      const agent: WantAgent = await wantAgent.getWantAgent(info);
      return agent;
    } catch (_err) {
      return null;
    }
  }

  private async ensureSession(
    abilityContext: common.UIAbilityContext,
  ): Promise<avSession.AVSession | null> {
    if (this.session !== null) {
      return this.session;
    }
    try {
      const created: avSession.AVSession = await avSession.createAVSession(
        abilityContext,
        'hghubx_media',
        'video',
      );
      this.session = created;
      this.sessionActivated = false;
      this.prevBound = false;
      this.nextBound = false;
      this.seekBound = false;
      this.lastMetaDigest = '';
      try {
        const agent: WantAgent | null = await this.buildLaunchWantAgent(abilityContext);
        if (agent !== null && this.session === created) {
          await created.setLaunchAbility(agent);
        }
      } catch (_launchErr) {
        // Best-effort launch ability binding.
      }
      try {
        created.on('play', this.handlePlay);
        created.on('pause', this.handlePause);
        created.on('stop', this.handleStop);
      } catch (_bindErr) {
        // Ignore unsupported session command listeners on restricted runtimes.
      }
      return created;
    } catch (_err) {
      return null;
    }
  }

  private syncCommandHandlers(
    session: avSession.AVSession,
    canPrev: boolean,
    canNext: boolean,
    canSeek: boolean,
  ): void {
    try {
      if (canPrev && !this.prevBound) {
        session.on('playPrevious', this.handlePrev);
        this.prevBound = true;
      } else if (!canPrev && this.prevBound) {
        session.off('playPrevious');
        this.prevBound = false;
      }
    } catch (_prevErr) {
      // Best-effort previous command toggle.
    }
    try {
      if (canNext && !this.nextBound) {
        session.on('playNext', this.handleNext);
        this.nextBound = true;
      } else if (!canNext && this.nextBound) {
        session.off('playNext');
        this.nextBound = false;
      }
    } catch (_nextErr) {
      // Best-effort next command toggle.
    }
    try {
      if (canSeek && !this.seekBound) {
        session.on('seek', this.handleSeek);
        this.seekBound = true;
      } else if (!canSeek && this.seekBound) {
        session.off('seek');
        this.seekBound = false;
      }
    } catch (_seekErr) {
      // Best-effort seek command toggle.
    }
  }

  private async decodeArtwork(base64: string): Promise<image.PixelMap | null> {
    if (base64.length === 0 || base64.length > MAX_ARTWORK_BASE64_CHARS) {
      return null;
    }
    let imageSource: image.ImageSource | null = null;
    try {
      const helper = new util.Base64Helper();
      const bytes: Uint8Array = helper.decodeSync(base64);
      if (bytes.byteLength === 0) {
        return null;
      }
      const copy: Uint8Array = bytes.slice();
      const buf: ArrayBuffer = copy.buffer as ArrayBuffer;
      imageSource = image.createImageSource(buf);
      const opts: image.DecodingOptions = {
        editable: false,
      };
      const pixelMap: image.PixelMap = await imageSource.createPixelMap(opts);
      return pixelMap;
    } catch (_err) {
      return null;
    } finally {
      if (imageSource !== null) {
        try {
          await imageSource.release();
        } catch (_relErr) {
          // Ignore ImageSource release failure.
        }
      }
    }
  }

  private async releasePixelMap(pm: image.PixelMap | null): Promise<void> {
    if (pm === null) {
      return;
    }
    try {
      await pm.release();
    } catch (_err) {
      // Ignore PixelMap release failure.
    }
  }

  private async startBackgroundTask(abilityContext: common.UIAbilityContext): Promise<void> {
    this.clearBgStopTimer();
    if (this.bgRunning || !this.shouldHoldBackgroundTask()) {
      return;
    }
    this.bgStarting = true;
    try {
      const agent: WantAgent | null = await this.buildLaunchWantAgent(abilityContext);
      if (agent === null || !this.shouldHoldBackgroundTask()) {
        return;
      }
      await backgroundTaskManager.startBackgroundRunning(
        abilityContext,
        backgroundTaskManager.BackgroundMode.AUDIO_PLAYBACK,
        agent,
      );
      this.bgRunning = true;
      if (!this.shouldHoldBackgroundTask()) {
        await this.stopBackgroundTask(abilityContext);
      }
    } catch (_err) {
      // HarmonyOS 2in1/PC or restricted environments may reject continuous tasks.
    } finally {
      this.bgStarting = false;
    }
  }

  private async stopBackgroundTask(abilityContext: common.UIAbilityContext): Promise<void> {
    this.clearBgStopTimer();
    if (!this.bgRunning) {
      return;
    }
    this.bgRunning = false;
    try {
      await backgroundTaskManager.stopBackgroundRunning(abilityContext);
    } catch (_err) {
      // Ignore if continuous task was already stopped by the system.
    }
  }

  private scheduleBackgroundStop(abilityContext: common.UIAbilityContext): void {
    if (this.bgStopTimer !== undefined || !this.bgRunning) {
      return;
    }
    this.bgStopTimer = setTimeout((): void => {
      this.bgStopTimer = undefined;
      if (this.disposed || (this.lastBackgroundPlay && this.lastPlaying)) {
        return;
      }
      void this.enqueue(async (): Promise<void> => {
        if (this.disposed || (this.lastBackgroundPlay && this.lastPlaying)) {
          return;
        }
        await this.stopBackgroundTask(abilityContext);
      });
    }, BG_PAUSE_GRACE_MS);
  }

  private async deactivateSession(): Promise<void> {
    this.clearSessionDeactivateTimer();
    const active: avSession.AVSession | null = this.session;
    if (active === null || !this.sessionActivated) {
      return;
    }
    this.sessionActivated = false;
    try {
      await active.deactivate();
    } catch (_err) {
      // Ignore deactivation errors if the system already deactivated the session.
    }
  }

  private scheduleSessionDeactivate(): void {
    if (this.sessionDeactivateTimer !== undefined || !this.sessionActivated || this.session === null) {
      return;
    }
    const gen: number = this.pauseDeactivateGen;
    this.sessionDeactivateTimer = setTimeout((): void => {
      this.sessionDeactivateTimer = undefined;
      if (this.disposed || this.lastPlaying || gen !== this.pauseDeactivateGen) {
        return;
      }
      void this.enqueue(async (): Promise<void> => {
        if (this.disposed || this.lastPlaying || gen !== this.pauseDeactivateGen) {
          return;
        }
        await this.deactivateSession();
      });
    }, PAUSE_DEACTIVATE_GRACE_MS);
  }

  private async destroySession(): Promise<void> {
    this.clearSessionDeactivateTimer();
    const active: avSession.AVSession | null = this.session;
    this.session = null;
    const wasActivated: boolean = this.sessionActivated;
    this.sessionActivated = false;
    this.prevBound = false;
    this.nextBound = false;
    this.seekBound = false;
    this.lastMetaDigest = '';
    if (active === null) {
      return;
    }
    try {
      active.off('play');
    } catch (_err) {}
    try {
      active.off('pause');
    } catch (_err) {}
    try {
      active.off('stop');
    } catch (_err) {}
    try {
      active.off('playNext');
    } catch (_err) {}
    try {
      active.off('playPrevious');
    } catch (_err) {}
    try {
      active.off('seek');
    } catch (_err) {}
    if (wasActivated) {
      try {
        await active.deactivate();
      } catch (_err) {}
    }
    try {
      await active.destroy();
    } catch (_err) {}
  }

  private async teardown(abilityContext: common.UIAbilityContext): Promise<void> {
    this.lastBackgroundPlay = false;
    this.lastPlaying = false;
    await this.stopBackgroundTask(abilityContext);
    await this.destroySession();
    const pm: image.PixelMap | null = this.cachedPixelMap;
    this.cachedPixelMap = null;
    this.cachedArtworkKey = '';
    await this.releasePixelMap(pm);
  }

  private async applySync(
    req: MediaSyncRequest,
    token: number,
    abilityContext: common.UIAbilityContext,
  ): Promise<boolean> {
    if (this.disposed || token !== this.opToken) {
      return true;
    }
    this.ensureAppStateListener(abilityContext);
    const playing: boolean = req.playing === true;
    const backgroundPlay: boolean = req.backgroundPlay === true;
    // Do not eagerly create or activate AVSession before playback actually starts.
    if (this.session === null && !playing) {
      this.lastBackgroundPlay = backgroundPlay;
      this.lastPlaying = false;
      if (backgroundPlay && this.inBackground) {
        this.scheduleBackgroundStop(abilityContext);
      } else {
        await this.stopBackgroundTask(abilityContext);
      }
      return true;
    }
    const session: avSession.AVSession | null = await this.ensureSession(abilityContext);
    if (session === null) {
      return false;
    }
    if (this.disposed || token !== this.opToken) {
      return true;
    }

    const artKey: string = typeof req.artworkKey === 'string' ? req.artworkKey : '';
    let previousPixelMap: image.PixelMap | null = null;
    let artworkChanged: boolean = false;

    if (artKey.length === 0) {
      if (this.cachedPixelMap !== null || this.cachedArtworkKey.length > 0) {
        previousPixelMap = this.cachedPixelMap;
        this.cachedPixelMap = null;
        this.cachedArtworkKey = '';
        artworkChanged = true;
      }
    } else if (artKey !== this.cachedArtworkKey) {
      const rawBase64: string | undefined =
        typeof req.artworkBase64 === 'string' && req.artworkBase64.length > 0
          ? req.artworkBase64
          : this.pendingArtworkKey === artKey
            ? this.pendingArtworkBase64
            : undefined;
      if (rawBase64 !== undefined && rawBase64.length > 0) {
        const decoded: image.PixelMap | null = await this.decodeArtwork(rawBase64);
        if (this.disposed || token !== this.opToken) {
          await this.releasePixelMap(decoded);
          return true;
        }
        if (this.pendingArtworkKey === artKey) {
          this.pendingArtworkBase64 = undefined;
        }
        previousPixelMap = this.cachedPixelMap;
        this.cachedPixelMap = decoded;
        this.cachedArtworkKey = decoded !== null ? artKey : '';
        artworkChanged = true;
      } else if (this.cachedPixelMap !== null || this.cachedArtworkKey.length > 0) {
        previousPixelMap = this.cachedPixelMap;
        this.cachedPixelMap = null;
        this.cachedArtworkKey = '';
        artworkChanged = true;
      }
    }

    const title: string =
      typeof req.title === 'string' && req.title.length > 0 ? req.title : 'HGhubX';
    const artist: string = typeof req.artist === 'string' ? req.artist : '';
    const album: string =
      typeof req.album === 'string' && req.album.length > 0 ? req.album : 'HGhubX';
    const durationMs: number = clampNonNegMs(req.durationMs);
    const metaDigest: string =
      String(title.length) + ':' + title + '|' +
      String(artist.length) + ':' + artist + '|' +
      String(album.length) + ':' + album + '|' +
      String(durationMs) + '|' + this.cachedArtworkKey;

    if (artworkChanged || metaDigest !== this.lastMetaDigest) {
      this.assetSeq += 1;
      const metadata: avSession.AVMetadata = {
        assetId: 'hg-' + String(this.assetSeq),
        title: title,
        artist: artist,
        album: album,
      };
      if (durationMs > 0) {
        metadata.duration = durationMs;
      }
      if (this.cachedPixelMap !== null) {
        metadata.mediaImage = this.cachedPixelMap;
      }
      try {
        await session.setAVMetadata(metadata);
        this.lastMetaDigest = metaDigest;
      } catch (_metaErr) {
        // Best-effort metadata update.
      }
    }

    await this.releasePixelMap(previousPixelMap);

    if (this.disposed || token !== this.opToken) {
      return true;
    }

    this.syncCommandHandlers(
      session,
      req.canPrev === true,
      req.canNext === true,
      durationMs > 0,
    );

    const rawPosMs: number = clampNonNegMs(req.positionMs);
    const clampedPosMs: number = durationMs > 0 ? Math.min(durationMs, rawPosMs) : rawPosMs;
    const position: avSession.PlaybackPosition = {
      elapsedTime: clampedPosMs,
      updateTime: Date.now(),
    };
    const playbackState: avSession.AVPlaybackState = {
      state: playing
        ? avSession.PlaybackState.PLAYBACK_STATE_PLAY
        : avSession.PlaybackState.PLAYBACK_STATE_PAUSE,
      position: position,
      speed: clampPlaybackRate(req.playbackRate),
    };
    try {
      await session.setAVPlaybackState(playbackState);
    } catch (_stateErr) {
      // Best-effort playback state update.
    }

    if (playing && !this.sessionActivated && !this.disposed && token === this.opToken) {
      try {
        await session.activate();
        this.sessionActivated = true;
      } catch (_actErr) {
        // Best-effort activation.
      }
    }

    this.lastBackgroundPlay = backgroundPlay;
    this.lastPlaying = playing;

    if (playing) {
      this.clearSessionDeactivateTimer();
    } else if (this.sessionActivated) {
      this.scheduleSessionDeactivate();
    }

    // Only hold a continuous AUDIO_PLAYBACK background task when background continuity
    // is actually needed (or when applicationStateChange listener is unavailable).
    const needsBackgroundTask: boolean =
      backgroundPlay && playing && (this.inBackground || this.appStateCallback === null);
    if (needsBackgroundTask) {
      await this.startBackgroundTask(abilityContext);
    } else if (backgroundPlay && !playing && (this.inBackground || this.appStateCallback === null)) {
      this.scheduleBackgroundStop(abilityContext);
    } else {
      await this.stopBackgroundTask(abilityContext);
    }

    return true;
  }

  onClosing(_context: BridgePluginHookContext): void {
    this.disposed = true;
    this.opToken += 1;
    this.clearBgStopTimer();
    this.clearSessionDeactivateTimer();
    this.unregisterAppStateListener();
    this.pendingArtworkKey = '';
    this.pendingArtworkBase64 = undefined;
  }

  async onDispose(context: BridgePluginHookContext): Promise<void> {
    this.disposed = true;
    this.opToken += 1;
    this.clearBgStopTimer();
    this.clearSessionDeactivateTimer();
    this.unregisterAppStateListener();
    this.pendingArtworkKey = '';
    this.pendingArtworkBase64 = undefined;
    await this.enqueue(async (): Promise<void> => {
      await this.teardown(context.abilityContext);
    });
  }

  async invokeAsync(
    action: string,
    payload: BridgeTypedValue,
    context: BridgeCallContext,
  ): Promise<BridgeTypedValue> {
    if (!context.isActive() || this.disposed) {
      return { typeName: MEDIA_ACK_TYPE, value: new MediaAckResponse(false) };
    }

    if (action === 'sync') {
      if (
        payload.typeName !== MEDIA_SYNC_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.media.sync requires bridge type \${MEDIA_SYNC_REQUEST_TYPE}\`);
      }
      const req = payload.value as MediaSyncRequest;
      if (req.playing === true) {
        this.clearSessionDeactivateTimer();
      }
      const artKey: string = typeof req.artworkKey === 'string' ? req.artworkKey : '';
      if (
        artKey.length > 0 &&
        typeof req.artworkBase64 === 'string' &&
        req.artworkBase64.length > 0
      ) {
        this.pendingArtworkKey = artKey;
        this.pendingArtworkBase64 = req.artworkBase64;
      } else if (artKey !== this.pendingArtworkKey) {
        this.pendingArtworkKey = '';
        this.pendingArtworkBase64 = undefined;
      }
      const token: number = ++this.opToken;
      let ok: boolean = true;
      await this.enqueue(async (): Promise<void> => {
        if (this.disposed || token !== this.opToken || !context.isActive()) {
          return;
        }
        ok = await this.applySync(req, token, context.abilityContext);
      });
      return { typeName: MEDIA_ACK_TYPE, value: new MediaAckResponse(ok) };
    }

    if (action === 'clear') {
      if (
        payload.typeName !== MEDIA_CLEAR_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.media.clear requires bridge type \${MEDIA_CLEAR_REQUEST_TYPE}\`);
      }
      this.opToken += 1;
      this.clearBgStopTimer();
      this.clearSessionDeactivateTimer();
      this.pendingArtworkKey = '';
      this.pendingArtworkBase64 = undefined;
      await this.enqueue(async (): Promise<void> => {
        await this.teardown(context.abilityContext);
      });
      return { typeName: MEDIA_ACK_TYPE, value: new MediaAckResponse(true) };
    }

    throw new Error(\`Unsupported hghubx.media action '\${action}'\`);
  }
}
`;

const BRIDGE_PLUGINS = [
  {
    className: "ShareBridgePlugin",
    fileName: "ShareBridgePlugin.ets",
    fileStem: "ShareBridgePlugin",
    source: SHARE_PLUGIN_ETS,
  },
  {
    className: "WindowBridgePlugin",
    fileName: "WindowBridgePlugin.ets",
    fileStem: "WindowBridgePlugin",
    source: WINDOW_PLUGIN_ETS,
  },
  {
    className: "HapticBridgePlugin",
    fileName: "HapticBridgePlugin.ets",
    fileStem: "HapticBridgePlugin",
    source: HAPTIC_PLUGIN_ETS,
  },
  {
    className: "MediaBridgePlugin",
    fileName: "MediaBridgePlugin.ets",
    fileStem: "MediaBridgePlugin",
    source: MEDIA_PLUGIN_ETS,
  },
];

function registerPluginInEntryAbility(entryAbilityPath, className, fileStem) {
  let code = fs.readFileSync(entryAbilityPath, "utf8");
  let changed = false;
  if (!code.includes(`from './${fileStem}'`)) {
    const importAnchor = "import { UrlPlugin } from '@ohos-rs/ability-plugin-url';";
    if (!code.includes(importAnchor)) {
      throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 UrlPlugin 导入行`);
    }
    code = code.replace(
      importAnchor,
      `${importAnchor}\nimport { ${className} } from './${fileStem}';`,
    );
    changed = true;
  }
  if (!code.includes(`new ${className}()`)) {
    const pluginAnchor = "new LazyPlugin(() => new UrlPlugin()),";
    if (!code.includes(pluginAnchor)) {
      throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 bridgePlugins 注册项`);
    }
    code = code.replace(
      pluginAnchor,
      `${pluginAnchor}\n    new LazyPlugin(() => new ${className}()),`,
    );
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(entryAbilityPath, code);
  }
}

function patchEntryAbilityTheme(entryAbilityPath) {
  let code = fs.readFileSync(entryAbilityPath, "utf8");
  let changed = false;

  if (!code.includes("ConfigurationConstant")) {
    const abilityKitImport = "import { AbilityConstant } from '@kit.AbilityKit';";
    if (!code.includes(abilityKitImport)) {
      throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 AbilityConstant 导入行`);
    }
    code = code.replace(
      abilityKitImport,
      "import { AbilityConstant, ConfigurationConstant } from '@kit.AbilityKit';",
    );
    changed = true;
  }

  if (!code.includes("COLOR_MODE_NOT_SET")) {
    const onCreateSuper = "    super.onCreate(want, launchParam);";
    if (!code.includes(onCreateSuper)) {
      throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 super.onCreate 调用行`);
    }
    code = code.replace(
      onCreateSuper,
      `    try {
      this.context.getApplicationContext().setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET);
    } catch (e) {
      console.warn('[Tauri] Failed to set follow-system colorMode: ' + JSON.stringify(e));
    }
${onCreateSuper}`,
    );
    changed = true;
  }

  const launchBarRe =
    /(setWindowSystemBarProperties\(\{\s*statusBarColor:\s*'#00000000',\s*statusBarContentColor:\s*')#FF000000(',\s*navigationBarColor:\s*'#00000000',\s*navigationBarContentColor:\s*')#FF000000(')/;
  if (launchBarRe.test(code)) {
    code = code.replace(launchBarRe, "$1#FFFFFFFF$2#FFFFFFFF$3");
    changed = true;
  }

  if (changed) {
    fs.writeFileSync(entryAbilityPath, code);
  }
  return changed;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findJson5BlockEnd(raw, openIndex, openChar, closeChar) {
  let depth = 0;
  let i = openIndex;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < raw.length) {
        if (raw[i] === "\\") {
          i += 2;
          continue;
        }
        if (raw[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function skipJson5Trivia(raw, startIndex) {
  let i = startIndex;
  while (i < raw.length) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

function ensurePermission(moduleJson5Path, permissionName) {
  if (!fs.existsSync(moduleJson5Path)) return false;
  const raw = fs.readFileSync(moduleJson5Path, "utf8");
  const existingRe = new RegExp(`["']${escapeRegExp(permissionName)}["']`);
  if (existingRe.test(raw)) return false;
  const match = /(?:["']requestPermissions["']|\brequestPermissions)\s*:\s*\[/.exec(raw);
  if (match) {
    const insertAt = match.index + match[0].length;
    const after = raw.slice(insertAt);
    const trimmedAfter = after.replace(/^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/, "");
    const trailingComma = trimmedAfter.startsWith("]") ? "" : ",";
    const entry = `\n      {\n        "name": "${permissionName}"\n      }${trailingComma}`;
    fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + entry + after);
    return true;
  }
  const moduleMatch = /"module"\s*:\s*\{/.exec(raw);
  if (!moduleMatch) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 缺少预期的 module 对象`);
  }
  const insertAt = moduleMatch.index + moduleMatch[0].length;
  const block = `\n    "requestPermissions": [\n      {\n        "name": "${permissionName}"\n      }\n    ],`;
  fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + block + raw.slice(insertAt));
  return true;
}

function ensureAbilityBackgroundMode(moduleJson5Path, abilityName, mode) {
  if (!fs.existsSync(moduleJson5Path)) return false;
  const raw = fs.readFileSync(moduleJson5Path, "utf8");
  const abilitiesMatch = /(?:["']abilities["']|\babilities)\s*:\s*\[/.exec(raw);
  if (!abilitiesMatch) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 缺少预期的 abilities 数组`);
  }
  const arrayOpen = abilitiesMatch.index + abilitiesMatch[0].length - 1;
  const arrayClose = findJson5BlockEnd(raw, arrayOpen, "[", "]");
  if (arrayClose < 0) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 的 abilities 数组括号不匹配`);
  }

  const nameRe = new RegExp(`(?:["']name["']|\\bname)\\s*:\\s*["']${escapeRegExp(abilityName)}["']`);
  const modeRe = new RegExp(`["']${escapeRegExp(mode)}["']`);

  let cursor = arrayOpen + 1;
  while (cursor < arrayClose) {
    cursor = skipJson5Trivia(raw, cursor);
    if (cursor >= arrayClose) break;
    if (raw[cursor] === ",") {
      cursor += 1;
      continue;
    }
    if (raw[cursor] !== "{") {
      cursor += 1;
      continue;
    }
    const objEnd = findJson5BlockEnd(raw, cursor, "{", "}");
    if (objEnd < 0 || objEnd > arrayClose) {
      throw new Error(`[patch-ohos-project] ${moduleJson5Path} 的 ability 对象括号不匹配`);
    }
    const objSlice = raw.slice(cursor, objEnd + 1);
    if (nameRe.test(objSlice)) {
      const bgMatch = /(?:["']backgroundModes["']|\bbackgroundModes)\s*:\s*\[/.exec(objSlice);
      if (bgMatch) {
        const bgOpen = cursor + bgMatch.index + bgMatch[0].length - 1;
        const bgClose = findJson5BlockEnd(raw, bgOpen, "[", "]");
        if (bgClose < 0 || bgClose > objEnd) {
          throw new Error(`[patch-ohos-project] ${moduleJson5Path} 的 backgroundModes 数组括号不匹配`);
        }
        const bgSlice = raw.slice(bgOpen, bgClose + 1);
        if (modeRe.test(bgSlice)) {
          return false;
        }
        const insertAt = bgOpen + 1;
        const after = raw.slice(insertAt);
        const trimmedAfter = after.replace(/^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/, "");
        const trailingComma = trimmedAfter.startsWith("]") ? "" : ",";
        const entry = `\n          "${mode}"${trailingComma}`;
        fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + entry + after);
        return true;
      }
      const insertAt = cursor + 1;
      const after = raw.slice(insertAt);
      const trimmedAfter = after.replace(/^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/, "");
      const trailingComma = trimmedAfter.startsWith("}") ? "" : ",";
      const block = `\n        "backgroundModes": [\n          "${mode}"\n        ]${trailingComma}`;
      fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + block + after);
      return true;
    }
    cursor = objEnd + 1;
  }

  throw new Error(`[patch-ohos-project] ${moduleJson5Path} 中未找到 ${abilityName} 定义`);
}

function ensureCompressNativeLibs(moduleJson5Path) {
  if (!fs.existsSync(moduleJson5Path)) return false;
  const raw = fs.readFileSync(moduleJson5Path, "utf8");
  const existing = /(^[ \t]*(?:["']compressNativeLibs["']|compressNativeLibs)\s*:\s*)(true|false)\b/m.exec(raw);
  if (existing) {
    if (existing[2] === "true") return false;
    const updated = raw.replace(existing[0], `${existing[1]}true`);
    fs.writeFileSync(moduleJson5Path, updated);
    return true;
  }
  const moduleMatch = /"module"\s*:\s*\{/.exec(raw);
  if (!moduleMatch) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 缺少预期的 module 对象`);
  }
  const insertAt = moduleMatch.index + moduleMatch[0].length;
  const after = raw.slice(insertAt);
  const trimmedAfter = after.replace(/^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/, "");
  const trailingComma = trimmedAfter.startsWith("}") ? "" : ",";
  const entry = `\n    "compressNativeLibs": true${trailingComma}`;
  fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + entry + after);
  return true;
}

let patchedCount = 0;
let themePatchCount = 0;
let vibratePermCount = 0;
let bgPermCount = 0;
let bgModeCount = 0;
let compressCount = 0;
for (const entryDir of ["entry_mobile", "entry_desktop"]) {
  const mainDir = path.join(ohosRoot, entryDir, "src", "main");
  const abilityDir = path.join(mainDir, "ets", "entryability");
  const entryAbilityPath = path.join(abilityDir, "EntryAbility.ets");
  if (!fs.existsSync(entryAbilityPath)) continue;

  for (const plugin of BRIDGE_PLUGINS) {
    fs.writeFileSync(path.join(abilityDir, plugin.fileName), plugin.source);
    registerPluginInEntryAbility(entryAbilityPath, plugin.className, plugin.fileStem);
  }
  fs.writeFileSync(path.join(abilityDir, "SourceBrowserSheet.ets"), SOURCE_BROWSER_SHEET_ETS);
  fs.writeFileSync(path.join(abilityDir, "BrowserFetchSheet.ets"), BROWSER_FETCH_SHEET_ETS);
  if (patchEntryAbilityTheme(entryAbilityPath)) {
    themePatchCount += 1;
  }

  const moduleJson5Path = path.join(mainDir, "module.json5");
  if (ensurePermission(moduleJson5Path, "ohos.permission.VIBRATE")) {
    vibratePermCount += 1;
  }
  if (ensurePermission(moduleJson5Path, "ohos.permission.KEEP_BACKGROUND_RUNNING")) {
    bgPermCount += 1;
  }
  if (ensureAbilityBackgroundMode(moduleJson5Path, "EntryAbility", "audioPlayback")) {
    bgModeCount += 1;
  }
  if (ensureCompressNativeLibs(moduleJson5Path)) {
    compressCount += 1;
  }
  patchedCount += 1;
}

if (patchedCount === 0) {
  throw new Error("[patch-ohos-project] 未找到任何 EntryAbility.ets，无法注入鸿蒙桥接插件");
}
console.log(
  `[patch-ohos-project] 已向 ${patchedCount} 个 HarmonyOS entry 注入 ShareBridgePlugin / WindowBridgePlugin / HapticBridgePlugin / MediaBridgePlugin（系统主题初始化 ${themePatchCount} 处，新增 VIBRATE 权限 ${vibratePermCount} 处，新增 KEEP_BACKGROUND_RUNNING 权限 ${bgPermCount} 处，新增 audioPlayback 后台模式 ${bgModeCount} 处，开启 compressNativeLibs ${compressCount} 处）`,
);
