import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { legacyCss } from "./scripts/legacy-css";

const host = process.env.TAURI_DEV_HOST;
const { version: standardVersion } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as { version: string };
const { version: tvVersion } = JSON.parse(
  readFileSync(new URL("./src-tauri/tauri.tv.conf.json", import.meta.url), "utf8"),
) as { version?: string };

function tvClassicScriptPlugin(): Plugin {
  return {
    name: "hghubx-tv-classic-script",
    apply: "build",
    enforce: "post",
    transformIndexHtml(html) {
      // Classic IIFE entry avoids <script type="module"> (Chromium 61+) and dynamic import() (Chromium 63+),
      // letting TV builds run down to Tauri 2's IPC protocol floor (Chromium 60).
      return html
        .replace(/<link\s+rel="modulepreload"[^>]*>\s*/gi, "")
        .replace(
          /<script\s+type="module"(?:\s+crossorigin)?\s+src="([^"]+)"><\/script>/gi,
          '<script defer src="$1"></script>',
        );
    },
  };
}

export default defineConfig(({ mode }) => {
  // Android TV 构建期指定 VITE_APP_EDITION=tv（scripts/build-android-tv.mjs 注入）；
  // 其余情况（含未设置）维持现有标准入口 src/main.tsx，构建行为不变。
  const edition =
    process.env.VITE_APP_EDITION ||
    loadEnv(mode, process.cwd(), "VITE_").VITE_APP_EDITION;
  const isTv = edition === "tv";
  const appVersion = isTv ? (tvVersion || standardVersion) : standardVersion;
  return {
    resolve: {
      alias: [
        {
          find: "@edition-bootstrap",
          replacement: fileURLToPath(
            new URL(
              isTv ? "./src/tv/bootstrap.tsx" : "./src/main.tsx",
              import.meta.url,
            ),
          ),
        },
        {
          find: /^hls\.js$/,
          replacement: "hls.js/dist/hls.light.mjs",
        },
      ],
    },
    // optimize:false 让 Tailwind 不做本地 lightningcss 优化，兼容性变换统一交给 legacyCss。
    plugins: [
      react(),
      tailwindcss({ optimize: false }),
      legacyCss(isTv ? { chrome: 60 } : { chrome: 66, safari: 13 }),
      ...(isTv ? [tvClassicScriptPlugin()] : []),
    ],
    clearScreen: false,
    // 标准版版本号读 package.json，TV 版读 src-tauri/tauri.tv.conf.json，避免界面与打包版本漂移
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
    },
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
      watch: { ignored: ["**/src-tauri/**"] },
    },
    envPrefix: ["VITE_", "TAURI_ENV_*"],
    worker: {
      // Classic IIFE workers run on Chromium 60-79 WebViews where module workers are absent.
      format: "iife",
    },
    build: {
      // 标准版面向老 Android WebView（Chromium 66）与 iOS 13/14；#138 三设备实测的组合。
      // TV 版全量从本地 APK 加载且无路由懒分包需求，单包经典脚本下探至 Tauri 2 IPC 协议下限 Chromium 60。
      target: isTv ? "chrome60" : ["chrome66", "safari14.1"],
      cssTarget: isTv ? "chrome60" : ["chrome66", "safari13"],
      cssCodeSplit: false,
      // legacyCss performs the final minification after compatibility transforms.
      cssMinify: false,
      minify: "esbuild",
      sourcemap: false,
      chunkSizeWarningLimit: isTv ? 2000 : 500,
      rollupOptions: {
        output: isTv
          ? {
              format: "iife",
              inlineDynamicImports: true,
            }
          : {
              manualChunks(id) {
                if (id.includes("node_modules/hls.js")) return "hls";
                return undefined;
              },
            },
      },
    },
  };
});
