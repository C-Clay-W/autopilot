// S4 本地候选的固定文件与完整性检查；仅供开发构建和验证，不是正式安装器。
import { isSessionPlugin, workPermissions } from "../src/shared/work/work-session-contract";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const pluginFiles = ["README.md", "THIRD_PARTY_NOTICES.txt", "dist/plugin.mjs", "dist/styles.css", "files.json", "manifest.json", "package.json"].sort();
export const pluginName = "@autopilot-agent/desktop-work-plugin";
export const pluginVersion = "0.1.0-s4.0";

/** 哈希只覆盖文件字节，避免时间戳和本地路径影响两次产物对照。 */
export function sha256(value: Buffer | string): string { return createHash("sha256").update(value).digest("hex"); }

/** 递归只接受普通文件和目录，符号链接不能绕过候选的固定清单。 */
function listFiles(directory: string, prefix = ""): string[] {
  return readdirSync(join(directory, prefix)).flatMap(function visit(name) {
    const path = prefix ? `${prefix}/${name}` : name;
    const stat = lstatSync(join(directory, path));
    if (stat.isSymbolicLink()) throw new Error("WORK_PACKAGE_LINK_DENIED");
    if (stat.isDirectory()) {
      if (path !== "dist") throw new Error("WORK_PACKAGE_FILES_INVALID");
      return listFiles(directory, path);
    }
    if (!stat.isFile()) throw new Error("WORK_PACKAGE_FILES_INVALID");
    return [path];
  }).sort();
}

/** 校验实际解包内容、API/开发兼容声明和逐文件哈希，缺入口或多文件均拒绝。 */
export function verifyWorkPlugin(directory: string): void {
  if (JSON.stringify(listFiles(directory)) !== JSON.stringify(pluginFiles)) throw new Error("WORK_PACKAGE_FILES_INVALID");
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  const sessions = isSessionPlugin(pkg.version);
  if (pkg.name !== pluginName || (!sessions && pkg.version !== pluginVersion) || pkg.private !== true || pkg.type !== "module" || pkg.main !== "./dist/plugin.mjs" || pkg.scripts || pkg.dependencies || pkg.peerDependencies) throw new Error("WORK_PACKAGE_IDENTITY_INVALID");
  if (manifest.schemaVersion !== 1 || manifest.id !== (sessions ? "autopilot.work" : "autopilot.work-sample") || manifest.version !== pkg.version || manifest.packageName !== pkg.name || manifest.hostApiVersion !== 1 || !manifest.devOnly || manifest.rendererEntry !== "./dist/plugin.mjs" || manifest.styleEntry !== "./dist/styles.css" || JSON.stringify(manifest.permissions) !== JSON.stringify(sessions ? workPermissions(pkg.version) : ["replay", "snapshot", "cancel", "observe"]) || JSON.stringify(manifest.desktopCompatibility) !== JSON.stringify({ channel: sessions ? "development-work" : "development-sample-only", appVersions: [] })) throw new Error("WORK_PACKAGE_MANIFEST_INVALID");
  const inventory = JSON.parse(readFileSync(join(directory, "files.json"), "utf8"));
  const files = pluginFiles.filter(function excludeInventory(path) { return path !== "files.json"; });
  if (inventory.algorithm !== "sha256" || JSON.stringify(Object.keys(inventory.files).sort()) !== JSON.stringify(files)) throw new Error("WORK_PACKAGE_INVENTORY_INVALID");
  for (const path of files) {
    const bytes = readFileSync(join(directory, path));
    if (inventory.files[path].sha256 !== sha256(bytes) || inventory.files[path].bytes !== bytes.length) throw new Error("WORK_PACKAGE_INTEGRITY_INVALID");
  }
}
