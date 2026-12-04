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
 *   2. `set-immersive`：切换主窗口状态栏／导航栏可见性，并尽力同步底部手势条 `navigationIndicator`；
 *      所有窗口操作均 `try/catch` 兜底，兼容 2in1／PC、悬浮窗与分屏模式。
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

const WINDOW_PLUGIN_ETS = `import {
  AsyncPluginBase,
  BridgeCallContext,
  BridgeContextRequirement,
  BridgeTypedValue,
} from '@ohos-rs/ability';
import window from '@ohos.window';

const ORIENTATION_REQUEST_TYPE = 'hghubx.window.OrientationRequest';
const IMMERSIVE_REQUEST_TYPE = 'hghubx.window.ImmersiveRequest';
const WINDOW_ACK_TYPE = 'hghubx.window.AckResponse';

interface OrientationRequest {
  landscape: boolean;
}

interface ImmersiveRequest {
  enabled: boolean;
}

class WindowAckResponse {
  readonly ok: boolean;

  constructor(ok: boolean) {
    this.ok = ok;
  }
}

export class WindowBridgePlugin extends AsyncPluginBase {
  readonly id: string = 'hghubx.window';
  readonly requires: BridgeContextRequirement[] = ['ability'];
  private orientationToken: number = 0;
  private immersiveToken: number = 0;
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

  async invokeAsync(
    action: string,
    payload: BridgeTypedValue,
    context: BridgeCallContext,
  ): Promise<BridgeTypedValue> {
    if (action === 'set-orientation') {
      if (
        payload.typeName !== ORIENTATION_REQUEST_TYPE ||
        typeof payload.value !== 'object' ||
        !payload.value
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
        typeof payload.value !== 'object' ||
        !payload.value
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
      } catch (_err) {
        // HarmonyOS PC / floating / split-screen windows may reject system bar updates with BusinessError.
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
      return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
    }

    throw new Error(\`Unsupported hghubx.window action '\${action}'\`);
  }
}
`;

const BRIDGE_PLUGINS = [
  {
    className: "ShareBridgePlugin",
    fileName: "ShareBridgePlugin.ets",
    source: SHARE_PLUGIN_ETS,
  },
  {
    className: "WindowBridgePlugin",
    fileName: "WindowBridgePlugin.ets",
    source: WINDOW_PLUGIN_ETS,
  },
];

let patchedCount = 0;
for (const entryDir of ["entry_mobile", "entry_desktop"]) {
  const abilityDir = path.join(ohosRoot, entryDir, "src", "main", "ets", "entryability");
  const entryAbilityPath = path.join(abilityDir, "EntryAbility.ets");
  if (!fs.existsSync(entryAbilityPath)) continue;

  const originalCode = fs.readFileSync(entryAbilityPath, "utf8");
  let code = originalCode;
  const importAnchor = "import { UrlPlugin } from '@ohos-rs/ability-plugin-url';";
  const pluginAnchor = "new LazyPlugin(() => new UrlPlugin()),";

  for (const plugin of BRIDGE_PLUGINS) {
    fs.writeFileSync(path.join(abilityDir, plugin.fileName), plugin.source);
    if (!code.includes(plugin.className)) {
      if (!code.includes(importAnchor)) {
        throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 UrlPlugin 导入行`);
      }
      code = code.replace(
        importAnchor,
        `${importAnchor}\nimport { ${plugin.className} } from './${plugin.className}';`,
      );
      if (!code.includes(pluginAnchor)) {
        throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 bridgePlugins 注册项`);
      }
      code = code.replace(
        pluginAnchor,
        `${pluginAnchor}\n    new LazyPlugin(() => new ${plugin.className}()),`,
      );
    }
  }

  if (code !== originalCode) {
    fs.writeFileSync(entryAbilityPath, code);
  }
  patchedCount += 1;
}

if (patchedCount === 0) {
  throw new Error("[patch-ohos-project] 未找到任何 EntryAbility.ets，无法注入鸿蒙桥接插件");
}
console.log(`[patch-ohos-project] 已向 ${patchedCount} 个 HarmonyOS entry 注入 ShareBridgePlugin / WindowBridgePlugin`);
