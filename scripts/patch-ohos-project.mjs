#!/usr/bin/env node
/**
 * 在 HarmonyOS CI 执行 `cargo tauri ohos init --ci` 后，为生成的 ArkTS 工程注入：
 *   - `ShareBridgePlugin`（`hghubx.share`）：沙箱路径转 `fileUri` 并优先系统分享/打开/另存为；
 *   - `HapticBridgePlugin`（`hghubx.haptic`）：经 `@kit.SensorServiceKit` 触发系统触觉反馈，并在
 *     `module.json5` 幂等补齐 `ohos.permission.VIBRATE`。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cwdOhosRoot = path.join(process.cwd(), "src-tauri", "gen", "ohos");
const ohosRoot = fs.existsSync(cwdOhosRoot)
  ? cwdOhosRoot
  : path.join(scriptRoot, "src-tauri", "gen", "ohos");

if (!fs.existsSync(ohosRoot)) {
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

let patchedCount = 0;
let permissionCount = 0;
for (const entryDir of ["entry_mobile", "entry_desktop"]) {
  const mainDir = path.join(ohosRoot, entryDir, "src", "main");
  const abilityDir = path.join(mainDir, "ets", "entryability");
  const entryAbilityPath = path.join(abilityDir, "EntryAbility.ets");
  if (!fs.existsSync(entryAbilityPath)) continue;

  fs.writeFileSync(path.join(abilityDir, "ShareBridgePlugin.ets"), SHARE_PLUGIN_ETS);
  fs.writeFileSync(path.join(abilityDir, "HapticBridgePlugin.ets"), HAPTIC_PLUGIN_ETS);

  registerPluginInEntryAbility(entryAbilityPath, "ShareBridgePlugin", "ShareBridgePlugin");
  registerPluginInEntryAbility(entryAbilityPath, "HapticBridgePlugin", "HapticBridgePlugin");

  if (ensureVibratePermission(path.join(mainDir, "module.json5"))) {
    permissionCount += 1;
  }
  patchedCount += 1;
}

if (patchedCount === 0) {
  throw new Error("[patch-ohos-project] 未找到任何 EntryAbility.ets，无法注入鸿蒙桥接插件");
}
console.log(
  `[patch-ohos-project] 已向 ${patchedCount} 个 HarmonyOS entry 注入 ShareBridgePlugin 与 HapticBridgePlugin（新增 VIBRATE 权限 ${permissionCount} 处）`,
);
