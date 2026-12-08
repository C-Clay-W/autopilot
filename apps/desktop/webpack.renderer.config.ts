// React 与 Tailwind 在隔离的浏览器环境编译，preload 仅使用 Electron 内建能力。
import type { Configuration } from "webpack";
import { resolve } from "node:path";

export const rendererConfig: Configuration = {
  devtool: "source-map",
  module: {
    rules: [
      { test: /\.(woff2|svg)$/, type: "asset/resource" },
      { test: /\.tsx?$/, exclude: /node_modules/, use: { loader: "ts-loader", options: { compilerOptions: { module: "esnext" } } } },
      { test: /\.css$/, use: ["style-loader", "css-loader", { loader: "postcss-loader", options: { postcssOptions: { plugins: { "@tailwindcss/postcss": {} } } } }] },
    ],
  },
  resolve: { extensions: [".js", ".ts", ".tsx", ".css"], alias: process.env.AUTOPILOT_WORK_SAMPLE === "1" ? {
    "work-sample-web-baseline": resolve(__dirname, ".local/work-sample-web-baseline/ToolCard.tsx"),
    ...(process.env.AUTOPILOT_WORK_CANDIDATE ? {
      "work-plugin-candidate$": resolve(process.env.AUTOPILOT_WORK_CANDIDATE, "dist/plugin.mjs"),
      "work-plugin-candidate-css$": resolve(process.env.AUTOPILOT_WORK_CANDIDATE, "dist/styles.css"),
    } : {}),
  } : {} },
};
