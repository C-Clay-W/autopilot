// 样例专用隔离桥仅提供版本化方法，订阅隐藏 Electron Event 并在退订时立即停投。
import { contextBridge, ipcRenderer } from "electron";
import { WORK_SAMPLE_REQUEST, WORK_SAMPLE_UPDATE, workFailure, type WorkSampleBridge, type WorkReply, type WorkSnapshot, type WorkSampleContext } from "../shared/work/work-plugin-contract";

let observer = 0;

/** 只调用固定通道；连接异常统一返回安全文案，不向插件泄露 Electron 异常。 */
async function invoke<T>(method: string, value?: unknown): Promise<WorkReply<T>> {
  try { return await ipcRenderer.invoke(WORK_SAMPLE_REQUEST, method, value); }
  catch { return workFailure("WORK_HOST_CLOSED"); }
}

const bridge: WorkSampleBridge = {
  /** 只读取当前宿主绑定的演示身份及首屏主题。 */
  getContext: function getContext() { return invoke<WorkSampleContext>("context"); },
  /** 请求只能提交契约 DTO，无法选择通道或调用任意主进程方法。 */
  request: function request(value) { return invoke<WorkSnapshot>("request", value); },
  /** 先挂本地观察再请求快照，事件和快照由 revision 合并，避免丢失订阅建立间隙的进度。 */
  subscribe: async function subscribe(target, listener) {
    const subscriptionId = `observe-${++observer}`;
    let active = true;
    /** 仅传递对应订阅的安全快照，不把 Electron 事件对象交给页面。 */
    function update(_event: Electron.IpcRendererEvent, value: { subscriptionId: string; snapshot: WorkSnapshot }): void {
      if (active && value.subscriptionId === subscriptionId) listener(value.snapshot);
    }
    ipcRenderer.on(WORK_SAMPLE_UPDATE, update);
    const reply = await invoke<WorkSnapshot>("subscribe", { ...target, subscriptionId });
    if (!reply.ok) { active = false; ipcRenderer.removeListener(WORK_SAMPLE_UPDATE, update); }
    return {
      reply,
      /** 本地先停投，主进程幂等撤销同一订阅；没有 cancel 或 Worker 退出副作用。 */
      unsubscribe: async function unsubscribe() {
        active = false;
        ipcRenderer.removeListener(WORK_SAMPLE_UPDATE, update);
        return invoke<null>("unsubscribe", { ...target, subscriptionId });
      },
    };
  },
};

contextBridge.exposeInMainWorld("autopilotWorkSample", Object.freeze(bridge));
