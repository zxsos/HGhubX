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

const WINDOW_PLUGIN_ETS = `import {
  AsyncPluginBase,
  BridgeCallContext,
  BridgeContextRequirement,
  BridgeTypedValue,
} from '@ohos-rs/ability';
import window from '@ohos.window';
import { deviceInfo } from '@kit.BasicServicesKit';

const ORIENTATION_REQUEST_TYPE = 'hghubx.window.OrientationRequest';
const IMMERSIVE_REQUEST_TYPE = 'hghubx.window.ImmersiveRequest';
const SYSTEM_BAR_THEME_REQUEST_TYPE = 'hghubx.window.SystemBarThemeRequest';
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

function ensureVibratePermission(moduleJson5Path) {
  if (!fs.existsSync(moduleJson5Path)) return false;
  const raw = fs.readFileSync(moduleJson5Path, "utf8");
  if (/["']ohos\.permission\.VIBRATE["']/.test(raw)) return false;
  const match = /"requestPermissions"\s*:\s*\[/.exec(raw);
  if (match) {
    const insertAt = match.index + match[0].length;
    const after = raw.slice(insertAt);
    const trimmedAfter = after.replace(/^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/, "");
    const trailingComma = trimmedAfter.startsWith("]") ? "" : ",";
    const entry = `\n      {\n        "name": "ohos.permission.VIBRATE"\n      }${trailingComma}`;
    fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + entry + after);
    return true;
  }
  const moduleMatch = /"module"\s*:\s*\{/.exec(raw);
  if (!moduleMatch) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 缺少预期的 module 对象`);
  }
  const insertAt = moduleMatch.index + moduleMatch[0].length;
  const block = `\n    "requestPermissions": [\n      {\n        "name": "ohos.permission.VIBRATE"\n      }\n    ],`;
  fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + block + raw.slice(insertAt));
  return true;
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
let permissionCount = 0;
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
  if (patchEntryAbilityTheme(entryAbilityPath)) {
    themePatchCount += 1;
  }

  const moduleJson5Path = path.join(mainDir, "module.json5");
  if (ensureVibratePermission(moduleJson5Path)) {
    permissionCount += 1;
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
  `[patch-ohos-project] 已向 ${patchedCount} 个 HarmonyOS entry 注入 ShareBridgePlugin / WindowBridgePlugin / HapticBridgePlugin（系统主题初始化 ${themePatchCount} 处，新增 VIBRATE 权限 ${permissionCount} 处，开启 compressNativeLibs ${compressCount} 处）`,
);
