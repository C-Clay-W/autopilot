// Work 插件开发宿主：绑定唯一示例工作区，校验来源和 DTO，在独立进程拥有回放。
import { app, BrowserWindow, ipcMain, nativeTheme, utilityProcess } from "electron";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPresentationState, reducePresentationInput } from "@autopilot-agent/presentation";
import manifest from "../../../plugins/work-sample/manifest.json";
import { replayEvents, sampleTarget, webBaseline } from "../../../plugins/work-sample/replay-fixture";
import { WORK_HOST_API_VERSION, WORK_SAMPLE_PERMISSIONS, WORK_SAMPLE_REQUEST, WORK_SAMPLE_UPDATE, workFailure, type WorkRequest, type WorkSnapshot } from "../../shared/work/work-plugin-contract";
import { isBootstrapRequestAllowed } from "../ipc-policy";

declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;
declare const WORK_REFERENCE_WEBPACK_ENTRY: string;

// 开发缓存独立于真实 Desktop，关闭后保留临时目录，不触碰用户持久配置。
app.setPath("userData", mkdtempSync(join(tmpdir(), "autopilot-work-sample-")));

/** 仅启动开发宿主，不读取用户配置、启动 PTY 或开放正式 Work 模式。 */
async function openSample(): Promise<void> {
  if (app.isPackaged || process.env.AUTOPILOT_WORK_SAMPLE !== "1") throw new Error("WORK_SAMPLE_DEVELOPMENT_ONLY");
  const expectedEntry = process.env.AUTOPILOT_WORK_CANDIDATE ? "./dist/plugin.mjs" : "./entry.tsx";
  if (manifest.schemaVersion !== 1 || manifest.id !== "autopilot.work-sample" || manifest.hostApiVersion !== WORK_HOST_API_VERSION || manifest.rendererEntry !== expectedEntry || !manifest.devOnly || JSON.stringify(manifest.permissions) !== JSON.stringify(WORK_SAMPLE_PERMISSIONS)) throw new Error("WORK_SAMPLE_MANIFEST_INVALID");
  const generation = randomUUID();
  const rendererUrl = new URL(MAIN_WINDOW_WEBPACK_ENTRY).href;
  const window = new BrowserWindow({ width: 1180, height: 820, minWidth: 800, title: "Work 插件开发样例", webPreferences: { preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false } });
  const reference = new BrowserWindow({ width: 850, height: 800, title: "Web 展示基线 · 只读参考", webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false } });
  reference.webContents.setWindowOpenHandler(function denyReferenceWindow() { return { action: "deny" }; });
  reference.webContents.on("will-navigate", function denyReferenceNavigation(event) { event.preventDefault(); });
  let snapshot: WorkSnapshot = { revision: 0, status: "idle", sequence: 0, totalEvents: replayEvents.length, presentation: createPresentationState() };
  let subscriptionId: string | undefined;
  let closing = false;
  let ready = false;
  let cancelPending = false;
  let executionTimer: ReturnType<typeof setTimeout> | undefined;
  const worker = utilityProcess.fork(join(__dirname, "work-sample-worker.cjs"), [generation], { serviceName: "Work sample replay", stdio: "ignore" });

  /** 仅发布安全投影，退订后不再向页面投递，宿主进度仍继续累积。 */
  function publish(): void {
    snapshot = { ...snapshot, revision: snapshot.revision + 1 };
    if (subscriptionId && !window.isDestroyed()) window.webContents.send(WORK_SAMPLE_UPDATE, { subscriptionId, snapshot });
  }

  /** 子进程异常、失联或消息不合约时保留已收到正文，显示明确失败。 */
  function failWorker(): void {
    if (closing) return;
    clearTimeout(executionTimer);
    snapshot = { ...snapshot, status: "failed", errorCode: "WORK_WORKER_FAILED" };
    publish();
    worker.kill();
  }

  /** 代次和单调序号由主进程复核；事件只从内置样例读取，不信任页面注入。 */
  function receive(value: { generation?: string; kind?: string; sequence?: number }): void {
    if (closing || !value || value.generation !== generation) return;
    if (value.kind === "ready") {
      ready = true;
      clearTimeout(startupTimer);
      if (cancelPending) worker.postMessage({ generation, kind: "cancel" });
      else if (snapshot.status === "running") worker.postMessage({ generation, kind: "replay" });
      return;
    }
    if (value.kind === "cancelled" && cancelPending) {
      clearTimeout(executionTimer);
      cancelPending = false;
      snapshot = { ...snapshot, status: snapshot.status === "completed" ? "completed" : "cancelled" };
      publish();
      return;
    }
    if (value.kind !== "tick" || snapshot.status !== "running" || typeof value.sequence !== "number" || !Number.isInteger(value.sequence) || value.sequence !== snapshot.sequence + 1 || value.sequence > replayEvents.length) { failWorker(); return; }
    const envelope = replayEvents[value.sequence - 1];
    if (value.sequence === replayEvents.length) clearTimeout(executionTimer);
    snapshot = { ...snapshot, sequence: value.sequence, presentation: reducePresentationInput(snapshot.presentation, { kind: "runtime_event", envelope }), status: value.sequence === replayEvents.length ? "completed" : "running" };
    publish();
  }
  const startupTimer = setTimeout(failWorker, 10000);
  worker.on("message", receive);
  worker.on("error", failWorker);
  worker.on("exit", function exited() { clearTimeout(startupTimer); if (!closing && snapshot.status !== "failed") failWorker(); });

  /** 同时约束窗口、顶层 Frame、完整 URL、版本、字段白名单和宿主绑定身份。 */
  ipcMain.handle(WORK_SAMPLE_REQUEST, function request(event, method: unknown, value?: unknown, ...extra: unknown[]) {
    if (!isBootstrapRequestAllowed(event.sender.id, window.webContents.id, event.senderFrame === window.webContents.mainFrame, event.senderFrame?.url ?? "", rendererUrl, 0)) return workFailure("WORK_SOURCE_DENIED");
    if (closing) return workFailure("WORK_HOST_CLOSED");
    if (extra.length) return workFailure("WORK_REQUEST_INVALID");
    if (method === "context" && value === undefined) return { ok: true, value: { ...sampleTarget, pluginId: manifest.id, baseline: webBaseline, theme: nativeTheme.shouldUseDarkColors ? "dark" : "light" } };
    if (!value || typeof value !== "object" || Array.isArray(value)) return workFailure("WORK_REQUEST_INVALID");
    const data = value as Record<string, unknown>;
    if (data.apiVersion !== WORK_HOST_API_VERSION) return workFailure("WORK_API_UNSUPPORTED");
    const fields = ["apiVersion", "workspaceId", "sessionId", "turnId", ...(method === "request" ? ["requestId", "operation"] : ["subscriptionId"])];
    if (Object.keys(data).some(function extra(key) { return !fields.includes(key); }) || Object.keys(data).length !== fields.length) return workFailure("WORK_REQUEST_INVALID");
    if (data.workspaceId !== sampleTarget.workspaceId || data.sessionId !== sampleTarget.sessionId || data.turnId !== sampleTarget.turnId) return workFailure("WORK_OWNERSHIP_DENIED");
    if (method === "subscribe" || method === "unsubscribe") {
      if (typeof data.subscriptionId !== "string" || !/^observe-\d{1,10}$/.test(data.subscriptionId)) return workFailure("WORK_REQUEST_INVALID");
      if (method === "unsubscribe") { if (subscriptionId === data.subscriptionId) subscriptionId = undefined; return { ok: true, value: null }; }
      subscriptionId = data.subscriptionId;
      return { ok: true, value: snapshot };
    }
    if (method !== "request" || typeof data.requestId !== "string" || !/^[\w-]{1,80}$/.test(data.requestId) || !["snapshot", "replay", "cancel"].includes(data.operation as string)) return workFailure("WORK_REQUEST_INVALID");
    const input = data as unknown as WorkRequest;
    if (snapshot.status === "failed") return workFailure("WORK_WORKER_FAILED");
    // 每个开发宿主只有一个固定 Turn，重复 replay 不重启，cancel 只影响仍活动的原回放。
    if (input.operation === "replay" && snapshot.status === "idle") {
      snapshot = { ...snapshot, status: "running" }; publish();
      executionTimer = setTimeout(failWorker, 20000);
      if (ready) worker.postMessage({ generation, kind: "replay" });
    }
    if (input.operation === "cancel" && snapshot.status === "running" && !cancelPending) {
      cancelPending = true;
      if (ready) worker.postMessage({ generation, kind: "cancel" });
    }
    return { ok: true, value: snapshot };
  });

  /** 刷新只释放旧观察连接；回放继续，页面可重订阅宿主累计快照。 */
  function detach(): void { subscriptionId = undefined; }
  window.webContents.on("did-start-navigation", detach);
  window.webContents.on("render-process-gone", detach);
  window.webContents.setWindowOpenHandler(function denyWindow() { return { action: "deny" }; });
  window.webContents.on("will-navigate", function denyNavigation(event) { event.preventDefault(); });
  /** 此窗口就是独立开发应用；关窗属于应用退出，通知 Worker 收尾后最多等待两秒。 */
  window.on("closed", function closeHost() {
    closing = true; detach(); clearTimeout(startupTimer); clearTimeout(executionTimer); ipcMain.removeHandler(WORK_SAMPLE_REQUEST);
    if (!reference.isDestroyed()) reference.destroy();
    if (worker.pid === undefined) { worker.kill(); app.quit(); return; }
    const timeout = setTimeout(function forceExit() { worker.kill(); app.quit(); }, 2000);
    worker.once("exit", function finished() { clearTimeout(timeout); app.quit(); });
    worker.postMessage({ generation, kind: "shutdown" });
  });
  await window.loadURL(rendererUrl);
  await reference.loadURL(WORK_REFERENCE_WEBPACK_ENTRY);
}

void app.whenReady().then(openSample).catch(function startupFailed() { console.error("WORK_SAMPLE_START_FAILED"); app.quit(); });
app.on("window-all-closed", function awaitWorkerCleanup() { /* 由 closeHost 等待 Worker 收尾后退出。 */ });
