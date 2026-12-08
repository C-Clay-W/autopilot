// 普通 Desktop 的 S5 回放宿主：复用 API 1 固定事件和归属门，不装配真实 Runtime。
import { BrowserWindow, ipcMain, nativeTheme, utilityProcess } from "electron";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createPresentationState, reducePresentationInput } from "@autopilot-agent/presentation";
import { replayEvents, sampleTarget, webBaseline } from "../../../plugins/work-sample/replay-fixture";
import { WORK_HOST_API_VERSION, WORK_SAMPLE_REQUEST, WORK_SAMPLE_UPDATE, workFailure, type WorkRequest, type WorkSnapshot } from "../../shared/work/work-plugin-contract";
import { isBootstrapRequestAllowed } from "../ipc-policy";

/** 每个普通 Desktop 窗口绑定一个只读样例，切模式只改变观察，不启动业务会话。 */
export function attachWorkReplay(window: BrowserWindow, rendererUrl: string): () => Promise<void> {
  const generation = randomUUID();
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
    if (method === "context" && value === undefined) return { ok: true, value: { ...sampleTarget, pluginId: "autopilot.work-sample", baseline: webBaseline, theme: nativeTheme.shouldUseDarkColors ? "dark" : "light" } };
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

  /** 页面刷新只撤销观察，Worker 的固定回放继续。 */
  function detach(): void { subscriptionId = undefined; }
  window.webContents.on("did-start-navigation", detach);
  window.webContents.on("render-process-gone", detach);
  /** 统一退出完成后发送 shutdown，最多等待两秒并回收此样例进程。 */
  return async function shutdown(): Promise<void> {
    if (closing) return;
    closing = true; detach(); clearTimeout(startupTimer); clearTimeout(executionTimer);
    ipcMain.removeHandler(WORK_SAMPLE_REQUEST);
    await new Promise<void>(function wait(resolve) {
      const timer = setTimeout(function force() { worker.kill(); resolve(); }, 2000);
      worker.once("exit", function exited() { clearTimeout(timer); resolve(); });
      worker.postMessage({ generation, kind: "shutdown" });
    });
  };
}
