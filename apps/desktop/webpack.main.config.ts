// 主进程只打包桌面代码，共享包保留公开发布产物与原生依赖布局。
import webpack, { type Configuration } from "webpack";
import { resolve } from "node:path";

export const mainConfig: Configuration = {
  entry: process.env.AUTOPILOT_WORK_SAMPLE === "1"
    ? { index: "./src/main/work/work-sample-main.ts", workSample: { import: "./src/worker/work-sample-worker.ts", filename: "work-sample-worker.cjs" } }
    : { index: "./src/main/main.ts", workSession: { import: "./src/worker/work-session-worker.ts", filename: "work-session-worker.cjs" }, orchestration: { import: "./src/worker/orchestration-bootstrap.ts", filename: "orchestration-worker.cjs" }, workSample: { import: "./src/worker/work-sample-worker.ts", filename: "work-sample-worker.cjs" }, workInstaller: { import: "./src/worker/work-plugin-installer.ts", filename: "work-plugin-installer.cjs" } },
  plugins: [{ apply: function useReleaseCatalog(compiler) {
    if (compiler.options.mode === "production") new webpack.NormalModuleReplacementPlugin(/plugins[\\/]work-compatibility\.json$/, resolve(__dirname, "resources/work-compatibility.json")).apply(compiler);
  } }],
  module: { rules: [{ test: /\.png$/, type: "asset/inline" }, { test: /\.tsx?$/, exclude: /node_modules/, use: "ts-loader" }] },
  resolve: { extensions: [".js", ".ts", ".tsx"], alias: process.env.AUTOPILOT_WORK_SAMPLE === "1" && process.env.AUTOPILOT_WORK_CANDIDATE ? {
    [resolve(__dirname, "plugins/work-sample/manifest.json")]: resolve(process.env.AUTOPILOT_WORK_CANDIDATE, "manifest.json"),
  } : {} },
  externals: {
    "node-pty": "commonjs node-pty",
    "@autopilot-agent/cli/dist/main.js": "commonjs @autopilot-agent/cli/dist/main.js",
    "@autopilot-agent/core": "commonjs @autopilot-agent/core",
    "@autopilot-agent/adapters": "commonjs @autopilot-agent/adapters",
    "@autopilot-agent/presentation": "commonjs @autopilot-agent/presentation",
  },
};
