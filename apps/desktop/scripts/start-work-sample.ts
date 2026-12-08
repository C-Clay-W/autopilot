// 只为开发命令设置样例开关，退出后不改变用户环境或正式启动入口。
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { verifyWorkPlugin } from "./work-plugin-package";

const localRequire = createRequire(__filename);

/** 从固定 Web 基线生成只读参考副本，仅补齐旧代码在 Desktop 严格类型上下文中的可选字段访问。 */
export function prepareWorkSampleWebBaseline(): void {
  const referenceDirectory = resolve(__dirname, "../.local/work-sample-web-baseline");
  mkdirSync(referenceDirectory, { recursive: true });
  for (const name of ["ToolCard", "ToolDetail"]) {
    const source = execFileSync("git", ["show", `6d532414:apps/web/app/chat/components/${name}.tsx`], { cwd: resolve(__dirname, "../../.."), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    // text 的非空判断不能让 TS 同时收窄 tool.diff；只修开发副本，不改变基线源文件或展示结果。
    const referenceSource = name === "ToolCard" ? source.replaceAll("tool.diff.files", "tool.diff?.files") : source;
    writeFileSync(join(referenceDirectory, `${name}.tsx`), referenceSource, "utf8");
  }
}

/** 准备参考副本后才启动 Forge；导入准备函数做定向编译时不启动应用或服务器。 */
function startSample(): void {
  const args = process.argv.slice(2);
  const candidate = args[0] === "--candidate" && args[1] ? resolve(args[1]) : undefined;
  if (args[0] === "--candidate" && !candidate) throw new Error("WORK_SAMPLE_CANDIDATE_REQUIRED");
  if (candidate) verifyWorkPlugin(candidate);
  prepareWorkSampleWebBaseline();
  const child = spawn(process.execPath, [localRequire.resolve("@electron-forge/cli/dist/electron-forge.js"), "start", ...args.slice(candidate ? 2 : 0)], {
    cwd: process.cwd(), stdio: "inherit", env: { ...process.env, AUTOPILOT_WORK_SAMPLE: "1", AUTOPILOT_WORK_CANDIDATE: candidate ?? "" },
  });
  /** 启动失败只报告固定错误，不输出环境或配置内容。 */
  child.on("error", function failed() { console.error("WORK_SAMPLE_LAUNCH_FAILED"); process.exitCode = 1; });
  /** 将 Forge 退出状态传回调用方，命令自身不做回放。 */
  child.on("exit", function finished(code) { process.exitCode = code ?? 1; });
}

if (require.main === module) startSample();
