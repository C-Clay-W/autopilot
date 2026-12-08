// Work 样例的版本化宿主契约：仅开放固定回放与安全投影，不开放 IPC、路径或模型配置。
import type { AgentPresentationState } from "@autopilot-agent/presentation";

export const WORK_SAMPLE_REQUEST = "desktop:work-sample:v1";
export const WORK_SAMPLE_UPDATE = "desktop:work-sample:update:v1";
export const WORK_HOST_API_VERSION = 1;
export const WORK_SAMPLE_PERMISSIONS = ["replay", "snapshot", "cancel", "observe"] as const;
export type WorkSampleCode = "WORK_API_UNSUPPORTED" | "WORK_REQUEST_INVALID" | "WORK_SOURCE_DENIED" | "WORK_OWNERSHIP_DENIED" | "WORK_WORKER_FAILED" | "WORK_HOST_CLOSED";
export type WorkReply<T> = { ok: true; value: T } | { ok: false; error: { code: WorkSampleCode; message: string } };
export interface WorkTarget { apiVersion: 1; workspaceId: string; sessionId: string; turnId: string }
export interface WorkRequest extends WorkTarget { requestId: string; operation: "replay" | "snapshot" | "cancel" }
export interface WorkSnapshot {
  revision: number;
  status: "idle" | "running" | "completed" | "cancelled" | "failed";
  sequence: number;
  totalEvents: number;
  presentation: AgentPresentationState;
  errorCode?: WorkSampleCode;
}
export interface WorkSampleContext extends WorkTarget { pluginId: string; baseline: string; theme: "light" | "dark" }
export interface WorkSubscription {
  reply: WorkReply<WorkSnapshot>;
  unsubscribe: () => Promise<WorkReply<null>>;
}
export interface WorkSampleBridge {
  getContext: () => Promise<WorkReply<WorkSampleContext>>;
  request: (value: WorkRequest) => Promise<WorkReply<WorkSnapshot>>;
  subscribe: (target: WorkTarget, listener: (snapshot: WorkSnapshot) => void) => Promise<WorkSubscription>;
}

/** 错误回执只包含固定文案，异常路径、栈和环境变量不进入 Renderer。 */
export function workFailure(code: WorkSampleCode): { ok: false; error: { code: WorkSampleCode; message: string } } {
  const messages: Record<WorkSampleCode, string> = {
    WORK_API_UNSUPPORTED: "宿主接口版本不兼容。",
    WORK_REQUEST_INVALID: "请求格式不正确。",
    WORK_SOURCE_DENIED: "该页面无权访问样例宿主。",
    WORK_OWNERSHIP_DENIED: "工作区、会话或回合不属于当前插件视图。",
    WORK_WORKER_FAILED: "回放进程异常，请关闭样例后重新打开。",
    WORK_HOST_CLOSED: "样例宿主连接已关闭，请重新打开。",
  };
  return { ok: false, error: { code, message: messages[code] } };
}
