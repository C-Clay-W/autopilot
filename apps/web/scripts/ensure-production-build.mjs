// 源码部署首次启动时补齐共享包与 Web 生产构建，后续启动复用已有产物。
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** 使用当前 Node 执行项目内的构建命令，构建失败时将退出码交还 npm。 */
function runBuild(entry, args) {
  const result = spawnSync(process.execPath, [require.resolve(entry), ...args], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

/** Web 在服务端通过各共享包的发布入口加载产物。 */
function missingPackage(name) {
  try { require.resolve(name); return false; }
  catch (error) { if (error.code === "MODULE_NOT_FOUND") return true; throw error; }
}

if (["@autopilot-agent/core", "@autopilot-agent/adapters", "@autopilot-agent/presentation"].some(missingPackage)) {
  runBuild("turbo/bin/turbo", ["run", "build", "--filter=@autopilot-agent/web^..."]);
}
if (!existsSync(new URL("../.next/BUILD_ID", import.meta.url))) {
  console.log("首次启动生产服务，正在构建 Web…");
  runBuild("next/dist/bin/next", ["build"]);
}
