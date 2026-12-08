// Forge 使用官方 Webpack/TypeScript 插件，输出 Windows 安装程序及桌面 ZIP。
import type { ForgeConfig } from "@electron-forge/shared-types";
import { resolve } from "node:path";
import { WebpackPlugin } from "@electron-forge/plugin-webpack";
import { MakerZIP } from "@electron-forge/maker-zip";
import { MakerNSIS } from "./scripts/nsis-maker";
import { mainConfig } from "./webpack.main.config";
import { rendererConfig } from "./webpack.renderer.config";
import { preloadConfig } from "./webpack.preload.config";
import { copyRuntimeDependencies, finalizeRuntimeManifest } from "./scripts/runtime-dependencies";
import { prepareDevelopmentRestart } from "./scripts/development-restart";

const config: ForgeConfig = {
  // Core 动态模块、原生包及 ripgrep 子进程沿用真实目录路径。
  packagerConfig: { asar: false, executableName: "autopilot-desktop", icon: resolve(__dirname, "src/assets/autopilot") },
  // node-pty 1.1.0 自带目标平台 N-API 预编译，打包 hook 校验身份，升级依赖时须复验。
  rebuildConfig: { ignoreModules: ["node-pty"] },
  makers: [
    new MakerNSIS(),
    new MakerZIP({}, ["win32", "darwin"]),
  ],
  hooks: { packageAfterCopy: copyRuntimeDependencies, packageAfterPrune: finalizeRuntimeManifest, preStart: prepareDevelopmentRestart },
  plugins: [
    new WebpackPlugin({
      // Desktop 开发服务器使用独立端口，避免占用 Web 常用的 3000。
      port: 3177,
      devServer: { client: { webSocketURL: "ws://localhost:3177/ws" } },
      devContentSecurityPolicy: "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://localhost:3177; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-src blob:",
      mainConfig,
      renderer: {
        config: rendererConfig,
        entryPoints: [
          { html: "./src/renderer/index.html", js: process.env.AUTOPILOT_WORK_SAMPLE === "1" ? (process.env.AUTOPILOT_WORK_CANDIDATE ? "./src/renderer/work-candidate.ts" : "./src/renderer/work-sample.tsx") : "./src/renderer/renderer.tsx", name: "main_window", preload: { js: process.env.AUTOPILOT_WORK_SAMPLE === "1" ? "./src/preload/work-sample-preload.ts" : "./src/preload/preload.ts", config: preloadConfig } },
          ...(process.env.AUTOPILOT_WORK_SAMPLE === "1" ? [{ html: "./src/renderer/index.html", js: "./src/renderer/work-sample-reference.tsx", name: "work_reference" }] : []),
        ],
      },
    }),
  ],
};

export default config;
