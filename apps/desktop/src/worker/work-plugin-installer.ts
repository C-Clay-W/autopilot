// 受限终端实际执行入口：参数由 Desktop 生成，不执行 npm 生命周期或任意 Shell 文本。
import { homedir } from "node:os";
import { installWork, readWorkCatalog, workPackageName, type WorkCatalog } from "../main/work/work-plugin-store";
import officialCatalog from "../../plugins/work-compatibility.json";

/** 确切命令只接收 install、可信清单、宿主版本与渠道，安装目录从进程用户目录解析。 */
async function main(): Promise<void> {
  const [operation, spec, flag, catalogPath, desktopVersion, channel] = process.argv.slice(2);
  if (operation !== "install" || flag !== "--catalog" || !spec.startsWith(workPackageName + "@") || !["development", "npm"].includes(channel) || process.argv.slice(2).length !== 6) throw new Error("WORK_INSTALL_COMMAND_INVALID");
  const abort = new AbortController();
  const timer = setTimeout(function timeout() { abort.abort(); }, 120000);
  process.on("SIGTERM", function interrupt() { abort.abort(); });
  const catalog = channel === "npm" && catalogPath === "bundled" ? officialCatalog as WorkCatalog : readWorkCatalog(catalogPath, channel === "development");
  try { await installWork(homedir(), catalog, desktopVersion, spec.slice(workPackageName.length + 1), function log(message) { console.log(message); }, abort.signal); }
  finally { clearTimeout(timer); }
}
void main().catch(function failed(error: Error) { console.error(/^[A-Z][A-Z_]+$/.test(error.message) ? error.message : "WORK_INSTALL_FAILED"); process.exitCode = 1; });
