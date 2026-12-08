// Work 安装存储：以 Desktop 外置可信清单为根，验证归档和文件后原子激活，绝不操作会话目录。
import { isSessionPlugin, workPermissions } from "../../shared/work/work-session-contract";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as tar from "tar";

export const workPackageName = "@autopilot-agent/desktop-work-plugin";
export const workFiles = ["README.md", "THIRD_PARTY_NOTICES.txt", "dist/plugin.mjs", "dist/styles.css", "files.json", "manifest.json", "package.json"].sort();
export interface WorkRelease { version: string; desktopVersions: string[]; hostApiVersion: 1; integrity: string; filesSha256: string; archive?: string }
export interface WorkCatalog { schemaVersion: 1; packageName: string; channel: "development" | "npm"; registry?: string; releases: WorkRelease[] }
export interface WorkInstalled { version: string; integrity: string; channel: "development" | "npm" }

/** 只接受完整 npm 版本，避免路径片段或模糊 tag 进入安装目标。 */
function versionParts(version: string): { numbers: number[]; prerelease?: string[] } {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
  if (!match) throw new Error("WORK_VERSION_INVALID");
  return { numbers: match.slice(1, 4).map(Number), prerelease: match[4]?.split(".") };
}

/** 按 SemVer 数字和预发布标识排序，正式版高于同编号候选。 */
function compareVersions(left: string, right: string): number {
  const a = versionParts(left), b = versionParts(right);
  for (let i = 0; i < 3; i++) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] - b.numbers[i];
  if (!a.prerelease || !b.prerelease) return a.prerelease ? -1 : b.prerelease ? 1 : 0;
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i], y = b.prerelease[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    return nx && ny ? Number(x) - Number(y) : nx ? -1 : ny ? 1 : x < y ? -1 : 1;
  }
  return 0;
}

/** 清单来自基础 Desktop，而非下载包；开发来源只在非发行应用读取。 */
export function readWorkCatalog(path: string, development: boolean): WorkCatalog {
  const catalog: WorkCatalog = JSON.parse(readFileSync(path, "utf8"));
  if (catalog.schemaVersion !== 1 || catalog.packageName !== workPackageName || catalog.channel !== (development ? "development" : "npm") || !Array.isArray(catalog.releases)) throw new Error("WORK_CATALOG_INVALID");
  for (const entry of catalog.releases) {
    versionParts(entry.version);
    if (entry.hostApiVersion !== 1 || !Array.isArray(entry.desktopVersions) || !entry.desktopVersions.every(function version(v) { return typeof v === "string"; }) || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity) || !/^[a-f0-9]{64}$/.test(entry.filesSha256)) throw new Error("WORK_CATALOG_INVALID");
    if (development && (typeof entry.archive !== "string" || !entry.archive.startsWith("file:"))) throw new Error("WORK_CATALOG_INVALID");
    if (!development && entry.archive !== undefined) throw new Error("WORK_CATALOG_INVALID");
  }
  if (new Set(catalog.releases.map(function key(entry) { return entry.version; })).size !== catalog.releases.length) throw new Error("WORK_CATALOG_INVALID");
  return catalog;
}

/** 最新版本仅从当前 Desktop 和 API 1 都兼容的可信条目中选取。 */
export function latestWorkRelease(catalog: WorkCatalog, desktopVersion: string): WorkRelease {
  const entries = catalog.releases.filter(function compatible(entry) { return entry.desktopVersions.includes(desktopVersion) && entry.hostApiVersion === 1; });
  entries.sort(function newest(a, b) { return compareVersions(b.version, a.version); });
  if (!entries.length) throw new Error("WORK_NO_COMPATIBLE_RELEASE");
  return entries[0];
}

/** 逐级拒绝链接及目录重定向；所有写入和删除限制在用户插件根的固定子目录。 */
export function workManagedRoot(home: string): string {
  const root = resolve(home, ".autopilot", "plugins", "desktop-work-plugin");
  let path = root;
  while (true) {
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error("WORK_PATH_LINK_DENIED");
    const parent = dirname(path);
    if (parent === path) break;
    path = parent;
  }
  return root;
}

/** JSON 以同目录重命名提交，失败时不会覆盖已有激活记录。 */
function atomicJson(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
  renameSync(temporary, path);
}

/** 管理目录必须有固定所有权标识，未知同名目录绝不接管或清除。 */
function ownRoot(home: string): string {
  const root = workManagedRoot(home);
  const marker = join(root, "owner.json");
  if (existsSync(root)) {
    if (!existsSync(marker) || lstatSync(marker).isSymbolicLink() || readFileSync(marker, "utf8") !== '{"owner":"autopilot-desktop-work-v1"}\n') throw new Error("WORK_DIRECTORY_NOT_OWNED");
  } else {
    mkdirSync(root, { recursive: true });
    writeFileSync(marker, '{"owner":"autopilot-desktop-work-v1"}\n', { flag: "wx" });
  }
  return root;
}

/** 失败安装也允许移除，但只在固定目录和所有权标识都可信时开放。 */
export function hasManagedWork(home: string): boolean {
  try {
    const root = workManagedRoot(home), marker = join(root, "owner.json");
    return existsSync(marker) && !lstatSync(marker).isSymbolicLink() && readFileSync(marker, "utf8") === '{"owner":"autopilot-desktop-work-v1"}\n';
  } catch { return false; }
}

/** 文件与目录仅允许普通类型和固定白名单，拒绝软链、额外内容及遗漏资源。 */
function listFiles(directory: string, prefix = ""): string[] {
  return readdirSync(join(directory, prefix)).flatMap(function visit(name) {
    const path = prefix ? `${prefix}/${name}` : name, stat = lstatSync(join(directory, path));
    if (stat.isSymbolicLink()) throw new Error("WORK_PACKAGE_LINK_DENIED");
    if (stat.isDirectory() && path === "dist") return listFiles(directory, path);
    if (!stat.isFile()) throw new Error("WORK_PACKAGE_FILES_INVALID");
    return [path];
  }).sort();
}

/** 包身份、页面权限、API、兼容声明和每个文件均独立检查；哈希信任根仍是外置归档清单。 */
export function verifyInstalledFiles(directory: string, release: WorkRelease, channel: WorkCatalog["channel"]): void {
  if (JSON.stringify(listFiles(directory)) !== JSON.stringify(workFiles)) throw new Error("WORK_PACKAGE_FILES_INVALID");
  const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  if (pkg.name !== workPackageName || pkg.version !== release.version || pkg.type !== "module" || pkg.main !== "./dist/plugin.mjs" || pkg.scripts || pkg.dependencies || pkg.peerDependencies) throw new Error("WORK_PACKAGE_IDENTITY_INVALID");
  const sessions = isSessionPlugin(release.version);
  if (manifest.schemaVersion !== 1 || manifest.id !== (sessions ? "autopilot.work" : "autopilot.work-sample") || manifest.packageName !== workPackageName || manifest.version !== release.version || manifest.hostApiVersion !== 1 || manifest.rendererEntry !== "./dist/plugin.mjs" || manifest.styleEntry !== "./dist/styles.css" || JSON.stringify(manifest.permissions) !== JSON.stringify(sessions ? workPermissions(release.version) : ["replay", "snapshot", "cancel", "observe"])) throw new Error("WORK_PACKAGE_MANIFEST_INVALID");
  if (channel === "development" ? manifest.devOnly !== true || manifest.desktopCompatibility?.channel !== (sessions ? "development-work" : "development-sample-only") : manifest.devOnly === true || JSON.stringify(manifest.desktopCompatibility?.appVersions) !== JSON.stringify(release.desktopVersions)) throw new Error("WORK_PACKAGE_COMPATIBILITY_INVALID");
  const inventoryBytes = readFileSync(join(directory, "files.json"));
  if (createHash("sha256").update(inventoryBytes).digest("hex") !== release.filesSha256) throw new Error("WORK_PACKAGE_INVENTORY_UNTRUSTED");
  const inventory = JSON.parse(inventoryBytes.toString("utf8"));
  const files = workFiles.filter(function exclude(file) { return file !== "files.json"; });
  if (inventory.algorithm !== "sha256" || JSON.stringify(Object.keys(inventory.files).sort()) !== JSON.stringify(files)) throw new Error("WORK_PACKAGE_INVENTORY_INVALID");
  for (const file of files) {
    const bytes = readFileSync(join(directory, file));
    if (inventory.files[file].bytes !== bytes.length || inventory.files[file].sha256 !== createHash("sha256").update(bytes).digest("hex")) throw new Error("WORK_PACKAGE_INTEGRITY_INVALID");
  }
}

/** 归档按清单 SHA-512 验证，包内自报哈希不能替换官方信任根。 */
function verifyArchive(bytes: Buffer, release: WorkRelease): void {
  if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== release.integrity) throw new Error("WORK_ARCHIVE_INTEGRITY_INVALID");
}

/** 有界读取 npm 响应并支持 Abort；异常、超时和中断均不激活半包。 */
async function fetchBytes(url: string, signal: AbortSignal, limit: number): Promise<Buffer> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname))) throw new Error("WORK_DOWNLOAD_URL_DENIED");
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok || !response.body) throw new Error("WORK_DOWNLOAD_FAILED");
  const chunks: Buffer[] = []; let length = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    length += chunk.length;
    if (length > limit) throw new Error("WORK_DOWNLOAD_TOO_LARGE");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** npm 渠道只查确切版本元数据，下载地址和 metadata integrity 都必须对应随 Desktop 的条目。 */
async function download(catalog: WorkCatalog, release: WorkRelease, signal: AbortSignal): Promise<Buffer> {
  if (catalog.channel === "development") return readFileSync(fileURLToPath(release.archive!));
  if (catalog.registry === "bundled:") {
    return readFileSync(join(__dirname, "../../..", "bundled-work.tgz"));
  }
  const registry = new URL(catalog.registry ?? "https://registry.npmjs.org/");
  const metadata = JSON.parse((await fetchBytes(new URL(`${encodeURIComponent(workPackageName)}/${release.version}`, registry).href, signal, 1024 * 1024)).toString("utf8"));
  if (metadata.name !== workPackageName || metadata.version !== release.version || metadata.dist?.integrity !== release.integrity || typeof metadata.dist?.tarball !== "string" || new URL(metadata.dist.tarball).origin !== registry.origin) throw new Error("WORK_NPM_IDENTITY_INVALID");
  return fetchBytes(metadata.dist.tarball, signal, 32 * 1024 * 1024);
}

/** 跨进程互斥只写本插件目录，失活进程留下的锁可在下次安全恢复。 */
function lockRoot(root: string): () => void {
  const path = join(root, "install.lock");
  if (existsSync(path)) {
    if (lstatSync(path).isSymbolicLink()) throw new Error("WORK_PATH_LINK_DENIED");
    const pid = Number(readFileSync(path, "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("WORK_INSTALL_LOCKED");
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false; }
    if (alive) throw new Error("WORK_INSTALL_LOCKED");
    rmSync(path);
  }
  writeFileSync(path, String(process.pid), { flag: "wx" });
  return function unlock() { rmSync(path, { force: true }); };
}

/** 实际安装到版本目录，最后一步才提交 current；中断和失败保留旧插件及输出。 */
export async function installWork(home: string, catalog: WorkCatalog, desktopVersion: string, version: string, log: (message: string) => void, signal: AbortSignal): Promise<void> {
  const release = latestWorkRelease(catalog, desktopVersion);
  if (release.version !== version) throw new Error("WORK_VERSION_SELECTION_CHANGED");
  const root = ownRoot(home), unlock = lockRoot(root);
  const stage = join(root, `.staging-${randomUUID()}`);
  try {
    if (existsSync(join(root, "remove.json"))) throw new Error("WORK_REMOVE_PENDING");
    log(`下载 ${workPackageName}@${release.version}（${catalog.channel}）`);
    const bytes = await download(catalog, release, signal);
    signal.throwIfAborted(); verifyArchive(bytes, release); log("归档 SHA-512 与 Desktop 可信清单一致");
    mkdirSync(stage); writeFileSync(join(stage, "archive.tgz"), bytes);
    // 解包前先检查整个 tar，拒绝重复路径、链接、越界路径和多余文件。
    const names = new Set<string>(); let total = 0; let invalid = false;
    await tar.t({ file: join(stage, "archive.tgz"), strict: true, onReadEntry: function entry(item) {
      const path = item.path.replace(/\/$/, "");
      if (item.type === "Directory" && ["package", "package/dist"].includes(path)) return;
      if (item.type !== "File" || !workFiles.includes(path.slice(8)) || !path.startsWith("package/") || names.has(path) || (total += item.size) > 32 * 1024 * 1024) { invalid = true; return; }
      names.add(path);
    } });
    if (invalid || names.size !== workFiles.length) throw new Error("WORK_ARCHIVE_FILES_INVALID");
    await tar.x({ file: join(stage, "archive.tgz"), cwd: stage, strict: true });
    verifyInstalledFiles(join(stage, "package"), release, catalog.channel); signal.throwIfAborted();
    log("包名、版本、Host API、兼容性、文件及 JS/CSS 入口检查通过");
    const versions = join(root, "versions"); mkdirSync(versions, { recursive: true });
    if (lstatSync(versions).isSymbolicLink()) throw new Error("WORK_PATH_LINK_DENIED");
    const destination = join(versions, release.version);
    if (existsSync(destination)) {
      if (lstatSync(destination).isSymbolicLink()) throw new Error("WORK_PATH_LINK_DENIED");
      verifyArchive(readFileSync(join(destination, "archive.tgz")), release);
      verifyInstalledFiles(join(destination, "package"), release, catalog.channel);
      log("复用已验证的相同版本");
    } else renameSync(stage, destination);
    atomicJson(join(root, "current.json"), { version: release.version, integrity: release.integrity, channel: catalog.channel });
    log("✓ 已安装，待重启启用");
  } finally {
    if (existsSync(stage)) rmSync(stage, { recursive: true, force: true });
    unlock();
  }
}

/** 每次冷启动重新核验来源及逐文件字节，未知旧版本保留磁盘但不加载。 */
export function installedWork(home: string, catalog: WorkCatalog, desktopVersion: string): { record: WorkInstalled; directory: string } | undefined {
  const root = workManagedRoot(home);
  if (!existsSync(root)) return;
  ownRoot(home);
  const current = join(root, "current.json");
  if (!existsSync(current)) return;
  if (lstatSync(current).isSymbolicLink()) throw new Error("WORK_PATH_LINK_DENIED");
  const record: WorkInstalled = JSON.parse(readFileSync(current, "utf8"));
  const release = catalog.releases.find(function trusted(entry) { return entry.version === record.version && entry.integrity === record.integrity && entry.desktopVersions.includes(desktopVersion) && record.channel === catalog.channel; });
  if (!release) throw new Error("WORK_INSTALLED_NOT_COMPATIBLE");
  const directory = join(root, "versions", release.version, "package");
  if (realpathSync(directory) !== resolve(directory)) throw new Error("WORK_PATH_LINK_DENIED");
  verifyArchive(readFileSync(join(dirname(directory), "archive.tgz")), release);
  verifyInstalledFiles(directory, release, catalog.channel);
  return { record, directory };
}

/** 当前版本冷验成功后，在安装锁内重新核对指针并清理受管旧版本。 */
export function pruneInstalledWork(home: string, catalog: WorkCatalog, active: WorkInstalled): void {
  const root = ownRoot(home), unlock = lockRoot(root);
  try {
    const current: WorkInstalled = JSON.parse(readFileSync(join(root, "current.json"), "utf8"));
    if (current.version !== active.version || current.integrity !== active.integrity || current.channel !== active.channel) return;
    const versions = join(root, "versions");
    if (realpathSync(versions) !== versions) throw new Error("WORK_PATH_LINK_DENIED");
    for (const { version } of catalog.releases) {
      if (compareVersions(version, current.version) >= 0) continue;
      const directory = join(versions, version);
      if (existsSync(directory)) {
        checkManagedPath(directory, root);
        rmSync(directory, { recursive: true });
      }
    }
  } finally { unlock(); }
}

/** 递归删除前验证路径仍在本插件目录中，拒绝任何符号链接。 */
function checkManagedPath(path: string, root: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !resolve(path).startsWith(root + sep)) throw new Error("WORK_PATH_LINK_DENIED");
  if (stat.isDirectory()) for (const name of readdirSync(path)) checkManagedPath(join(path, name), root);
}

/** 移除先持久登记，当前窗口继续使用已加载页面，统一退出完成后再删固定受管目录。 */
export function markWorkRemoval(home: string): void {
  if (!hasManagedWork(home)) throw new Error("WORK_DIRECTORY_NOT_OWNED");
  const root = ownRoot(home), unlock = lockRoot(root);
  try { atomicJson(join(root, "remove.json"), { remove: true }); } finally { unlock(); }
}

/** 只在冷启动处理完整移除；递归拒绝链接，保留可重试标记和所有旁路用户数据。 */
export function finishWorkRemoval(home: string): boolean {
  const root = workManagedRoot(home);
  if (!existsSync(join(root, "remove.json"))) return false;
  ownRoot(home);
  const unlock = lockRoot(root);
  try {
    for (const name of readdirSync(root)) checkManagedPath(join(root, name), root);
    // 最后删除所有权和移除标记，部分失败仍可在下次冷启动重试。
    for (const name of readdirSync(root)) if (!["owner.json", "remove.json", "install.lock"].includes(name)) rmSync(join(root, name), { recursive: true, force: true });
  } finally { unlock(); }
  rmSync(join(root, "remove.json")); rmSync(join(root, "owner.json")); rmSync(root, { recursive: true });
  return true;
}
