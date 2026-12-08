// Work 设置宿主：固定终端命令、有限状态、可信冷启动和重启请求，不接收页面 Shell 文本。
import { app, net, protocol } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import officialCatalog from "../../../plugins/work-compatibility.json";
import type { WorkInstallState } from "../../shared/work/work-install-contract";
import { finishWorkRemoval, pruneInstalledWork, hasManagedWork, installedWork, installWork, latestWorkRelease, markWorkRemoval, readWorkCatalog, workManagedRoot, workPackageName, type WorkCatalog } from "./work-plugin-store";

protocol.registerSchemesAsPrivileged([{ scheme: "autopilot-desktop", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
export const desktopRendererUrl = "autopilot-desktop://app/main_window/index.html";

/** 命令只用于内置受限终端；显示的参数与 spawn 实参完全一致且不经 Shell。 */
function quote(value: string): string { return process.platform === "win32" ? '"' + value.replaceAll('"', '\\"') + '"' : "'" + value.replaceAll("'", "'\\''") + "'"; }

/** 控制一个 Desktop 的安装作业，重试保留输出，每次必须重新准备并显式执行。 */
export class WorkInstallHost {
  private catalog: WorkCatalog = officialCatalog as WorkCatalog;
  private catalogPath = "bundled";
  private development = false;
  onMenuChanged?:()=>void;
  private child?: ChildProcess;
  private stopped = false;
  private args: string[] = [];
  private executable = "";
  private loaded = false;
  private coldDirectory?: string;
  private coldVersion?: string;
  private value: WorkInstallState = { status: "absent", output: "", development: false, available: false };
  constructor(private readonly home = homedir()) {}

  /** 普通开发入口读取显式 prepare 的候选；正式应用只使用基础包随附清单。 */
  async initialize(): Promise<void> {
    try {
      finishWorkRemoval(this.home);
      const developmentPath = join(app.getAppPath(), ".local/work-plugin-development.json");
      if (!app.isPackaged && existsSync(developmentPath)) {
        this.development = true; this.catalogPath = developmentPath;
        this.catalog = readWorkCatalog(developmentPath, true);
      }
      if (app.isPackaged && this.catalog.registry === "bundled:") {
        const marker = join(this.home, "work-preinstalled.json");
        const release = latestWorkRelease(this.catalog, app.getVersion());
        const current = join(workManagedRoot(this.home), "current.json");
        const firstInstall = !existsSync(marker);
        const previous = existsSync(current) && hasManagedWork(this.home) && JSON.parse(readFileSync(current, "utf8"));
        const upgrade = previous && this.catalog.releases.some(function trusted(entry) {
          return entry.version !== release.version && entry.version === previous.version && entry.integrity === previous.integrity && previous.channel === "npm";
        });
        if (firstInstall || upgrade) {
          await installWork(this.home, this.catalog, app.getVersion(), release.version, function quiet() {}, new AbortController().signal);
          if (firstInstall) writeFileSync(marker, JSON.stringify({ version: release.version }), { flag: "wx" });
        }
      }
      const installed = installedWork(this.home, this.catalog, app.getVersion());
      if (installed && app.isPackaged && this.catalog.registry === "bundled:") {
        try { pruneInstalledWork(this.home, this.catalog, installed.record); }
        catch { this.append("旧插件清理延至下次启动。\r\n"); }
      }
      this.coldDirectory = installed?.directory; this.coldVersion = installed?.record.version;
      this.value = { ...this.value, development: this.development, status: installed ? "installed" : "absent", version: installed?.record.version };
    } catch (error) { this.failure(error); }
  }

  /** 本地同源协议只开放已冷验的 JS/CSS；外壳资源从现有 Forge 入口映射，CSP 保持 self。 */
  serve(originalRendererUrl: string): void {
    const directory = this.coldDirectory;
    const frozen = directory ? new Map(["plugin.mjs", "styles.css"].map(function asset(name) { return [name, readFileSync(join(directory, "dist", name))] as const; })) : new Map<string, Buffer>();
    protocol.handle("autopilot-desktop", async function handle(request) {
      const url = new URL(request.url);
      if (url.host !== "app" || request.method !== "GET") return new Response(null, { status: 403 });
      if (url.pathname.startsWith("/work/")) {
        const name = url.pathname.slice(6), bytes = frozen.get(name);
        return bytes ? new Response(new Uint8Array(bytes), { headers: { "Content-Type": name.endsWith("mjs") ? "text/javascript" : "text/css", "Cache-Control": "no-store" } }) : new Response(null, { status: 404 });
      }
      if (!/^\/(?:main_window\/|main_window\.[a-f0-9]+\.hot-update\.(?:js|json)|[a-f0-9]+\.(?:svg|woff2)$)/.test(url.pathname) || url.pathname.includes("..")) return new Response(null, { status: 404 });
      const original = new URL(originalRendererUrl);
      const target = original.protocol === "file:" ? new URL(url.pathname.startsWith("/main_window/") ? url.pathname.slice("/main_window/".length) : "../" + url.pathname.slice(1), original) : new URL(url.pathname + url.search, original);
      const response = await net.fetch(target.href);
      const headers = new Headers(response.headers);
      // 统一使用页面已有的严格策略，不继承 Forge 默认的 unsafe-eval 响应头。
      headers.set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://localhost:3177; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-src blob:");
      return new Response(response.body, { status: response.status, headers });
    });
  }

  /** 仅实际 ESM/CSS 挂载成功回执后才开放顶层 Work 导航。 */
  setLoaded(ok: boolean): void {
    if (!this.coldDirectory) throw new Error("WORK_NOT_LOADED");
    this.loaded = ok; this.value.available = ok;
    this.value.loadError = ok ? undefined : "Work 页面加载失败，可移除后重新安装。"; this.onMenuChanged?.();
  }
  /** 已验证版本固定到本次冷启动，安装新版本后也不能提前获得其权限。 */
  coldPluginVersion(): string | undefined { return this.coldVersion; }
  /** 本次进程只装配冷启动已验证的包。 */
  hasColdPlugin(): boolean { return !!this.coldDirectory; }
  /** 状态不含归档 URL、用户文件内容或进程能力。 */
  state(): WorkInstallState { return { ...this.value, activeVersion: this.coldVersion, development: this.development, available: this.loaded, removable: hasManagedWork(this.home) }; }
  /** 只读当前渠道的兼容清单；本地候选可在开发进程运行期间更新。 */
  checkUpdate():WorkInstallState {
    if(this.value.status!=="installed")throw new Error("WORK_NOT_INSTALLED");
    if(this.development)this.catalog=readWorkCatalog(this.catalogPath,true);
    const release=latestWorkRelease(this.catalog,app.getVersion());
    this.value.updateVersion=release.version;
    return this.state();
  }
  /** 终端日志保留当前应用的历史尝试，并限制总长度。 */
  private append(data: string): void { this.value.output = (this.value.output + data).slice(-256 * 1024); }
  /** 错误仅暴露固定 code，避免异常路径和环境进入页面。 */
  private failure(error: unknown): void {
    const code = error instanceof Error && /^[A-Z][A-Z_]+$/.test(error.message) ? error.message : "WORK_INSTALL_FAILED";
    this.value.status = "failed"; this.append(`${code}\r\n`); this.onMenuChanged?.();
  }
  /** 在用户点击安装/重试时生成精确命令；不下载、不启动子进程。 */
  prepare(node: string): WorkInstallState {
    if (this.child || this.value.status === "remove-pending") return this.state();
    try {
      const release = latestWorkRelease(this.catalog, app.getVersion());
      this.executable = node;
      this.args = [join(__dirname, "work-plugin-installer.cjs"), "install", `${workPackageName}@${release.version}`, "--catalog", this.catalogPath, app.getVersion(), this.catalog.channel];
      this.value.command = (process.platform === "win32" ? "& " : "") + [node, ...this.args].map(quote).join(" ");
      this.value.version = release.version; this.value.status = "ready"; this.onMenuChanged?.();
    } catch (error) { this.failure(error); }
    return this.state();
  }
  /** 只有 ready 收到回车才能 spawn，参数使用宿主保存副本。 */
  execute(): WorkInstallState {
    if (this.child || this.value.status !== "ready") return this.state();
    this.stopped = false; this.value.status = "installing";
    this.append(`\r\n$ ${this.value.command}\r\n`);
    try {
      this.child = spawn(this.executable, this.args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: this.home, USERPROFILE: this.home } });
      const owner = this;
      this.child.stdout!.on("data", function output(data: Buffer) { owner.append(data.toString("utf8").replaceAll("\n", "\r\n")); });
      this.child.stderr!.on("data", function output(data: Buffer) { owner.append(data.toString("utf8").replaceAll("\n", "\r\n")); });
      this.child.once("error", function failed(error) { owner.child = undefined; owner.failure(error); });
      this.child.once("close", function finished(code) {
        owner.child = undefined;
        try {
          if (owner.stopped || code !== 0) throw new Error(owner.stopped ? "WORK_INSTALL_INTERRUPTED" : "WORK_INSTALL_FAILED");
          const installed = installedWork(owner.home, owner.catalog, app.getVersion());
          if (!installed || installed.record.version !== owner.value.version) throw new Error("WORK_INSTALL_NOT_VERIFIED");
          owner.loaded = false; owner.value.available = false; owner.value.status = "installed"; owner.value.command = undefined; owner.onMenuChanged?.();
        } catch (error) { owner.failure(error); }
      });
    } catch (error) { this.child = undefined; this.failure(error); }
    return this.state();
  }
  /** 中断只终止本宿主启动的安装子进程，旧插件保持原记录。 */
  interrupt(): WorkInstallState { if (this.child) { this.stopped = true; this.child.kill(); } else if (this.value.status === "ready") this.failure(new Error("WORK_INSTALL_INTERRUPTED")); return this.state(); }
  /** 移除包括待启用状态；磁盘删除延后到下次冷启动。 */
  remove(): WorkInstallState {
    if (this.child) return this.state();
    try { markWorkRemoval(this.home); this.value.status = "remove-pending"; this.value.command = undefined; this.onMenuChanged?.(); }
    catch (error) { this.failure(error); }
    return this.state();
  }
  /** 退出确认先涵盖安装进程，取消退出时不影响仍在运行的作业。 */
  isInstalling(): boolean { return !!this.child; }
  /** 用户确认退出后等待本安装进程停止，随后才允许重启。 */
  async shutdown(): Promise<void> {
    if (!this.child) return;
    const child = this.child;
    await new Promise<void>(function stop(resolve) { child.once("close", function closed() { resolve(); }); child.kill(); });
  }
}
