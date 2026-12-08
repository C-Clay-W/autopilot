/** 普通 Work 撤销入口，预览与一次确认均绑定当前受信会话。 */
import { randomUUID } from "node:crypto";
import type { AgentRuntime } from "@autopilot-agent/core";
import { redactPresentationText } from "@autopilot-agent/presentation";
import { readRequestObject } from "@/lib/runtime-host/web-http-error";
import { toWorkSessionErrorResponse, workSessionErrorResponse } from "@/lib/workspace-host/work-session-error";
import { runWorkspaceSessionRoute } from "@/lib/workspace-host/workspace-session-route";
import { validateWorkJobRequestSource } from "@/lib/workspace-host/web-workspace-jobs";

interface Preview { token: string; turnId: string; revision: string; expiresAt: number }
const byRuntime = new WeakMap<AgentRuntime, Map<string, Preview>>();

/** 将撤销结果收敛为固定状态和安全文案，不向浏览器返回 Core 错误正文。 */
function result(status: "unavailable" | "completed" | "failed", message: string): Response {
  return Response.json({ status, message }, { headers: { "Cache-Control": "no-store" } });
}

/** 在同一会话锁内校验状态、打开预览或消耗精确的单次确认。 */
export async function POST(request: Request, { params }: { params: Promise<{ workspaceId: string; sessionId: string }> }) {
  const rejected = validateWorkJobRequestSource(request, true);
  if (rejected) return rejected;
  return runWorkspaceSessionRoute(params, async function undo(context, sessionId) {
    let body: Record<string, unknown>;
    try { body = await readRequestObject(request, "INVALID_SESSION_REQUEST"); }
    catch (error) { return toWorkSessionErrorResponse(error); }
    const { operation, turnId, token } = body;
    if (Object.keys(body).some(function extra(key) { return !["operation", "turnId", "token"].includes(key); }) ||
      turnId !== undefined && (typeof turnId !== "string" || !/^[\w-]{1,128}$/.test(turnId)) ||
      (operation === "preview" ? token !== undefined : !["confirm", "cancel"].some(function known(op) { return op === operation; }) ||
        typeof turnId !== "string" || typeof token !== "string" || !/^[a-f0-9-]{36}$/.test(token))) {
      return workSessionErrorResponse("INVALID_SESSION_REQUEST");
    }
    const { runtime } = context;
    const ports = context.compositionRoot.getRuntimePorts?.();
    if (!ports) throw new Error("STORE_UNAVAILABLE");
    let previews = byRuntime.get(runtime);
    if (!previews) byRuntime.set(runtime, previews = new Map());
    const sessions = previews;
    return ports.threadStore.withSessionLock(sessionId, async function locked() {
      const prior = sessions.get(sessionId);
      if (operation !== "preview") {
        if (!prior || prior.expiresAt < Date.now() || prior.turnId !== turnId || prior.token !== token) {
          return result("unavailable", "预览已失效，请重新预览本轮修改。");
        }
        sessions.delete(sessionId);
        if (operation === "cancel") return result("unavailable", "已取消撤销。");
      }

      const execution = await runtime.turns.getExecutionState({ sessionId });
      const local = execution?.turnId ? context.turnHost?.status(execution.turnId) : undefined;
      if (execution && (execution.execution !== "inactive" || execution.waiting) || local?.state === "running") {
        return result("unavailable", "当前回合还在执行或等待操作，结束后再撤销。");
      }

      if (operation === "confirm" && prior) {
        try {
          const outcome = await runtime.undo.execute({ sessionId, confirmed: true, expectedTurnId: prior.turnId, expectedRevision: prior.revision });
          return outcome.status === "completed" ? result("completed", "已撤销本轮文件修改。") : result("failed", "撤销未完成，请核对文件状态。");
        } catch {
          return result("failed", "撤销未完成。目标、文件状态或权限可能已变化，请重新预览。");
        }
      }

      sessions.delete(sessionId);
      // 无指定卡片时从会话账本取候选 ID，再用 Core 的指定轮只读预览执行全部校验。
      const records = (await ports.fileMutationStore.listBySession(sessionId)).filter(function original(m) {
        return m.sessionId === sessionId && m.status === "applied" && m.operation !== "undo";
      });
      const target = typeof turnId === "string" ? turnId : records.filter(function outstanding(m) { return !m.undoneBy; })
        .sort(function mostRecent(a, b) { return b.createdAt - a.createdAt; })[0]?.turnId;
      if (!target) return result("unavailable", "没有可撤销的修改。");
      const own = records.filter(function source(m) { return m.turnId === target; });
      if (own.length && own.every(function undone(m) { return !!m.undoneBy; })) return result("unavailable", "本轮文件修改已撤销。");
      const preview = await runtime.undo.preview({ sessionId, expectedTurnId: target });
      if (preview.status !== "available" || !preview.revision || preview.turnId !== target) {
        return result("unavailable", preview.turnId && preview.turnId !== target ? "此卡不是最近可撤销的修改回合。"
          : preview.reason === "UNDO_CONFLICT" ? "文件状态已变化，无法安全撤销。"
          : preview.reason === "UNDO_NOT_FOUND" ? "没有可撤销的修改。" : "本轮修改当前无法安全撤销。");
      }
      const next = { token: randomUUID(), turnId: target, revision: preview.revision, expiresAt: Date.now() + 5 * 60_000 };
      for (const [id, entry] of sessions) if (entry.expiresAt < Date.now()) sessions.delete(id);
      sessions.set(sessionId, next);
      const paths = [...new Set(preview.files.map(function file(entry) { return entry.path; }))];
      const files = paths.map(function display(path) { return path.startsWith("ext:") ? "工作区外文件 · " + redactPresentationText(path.split(/[/\\\\]/).at(-1) ?? "") : redactPresentationText(path); });
      return Response.json({ status: "available", turnId: target, token: next.token, files }, { headers: { "Cache-Control": "no-store" } });
    });
  }, { requireWritable: true });
}
