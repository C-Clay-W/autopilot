/**
 * turn-state/route.ts — 普通 Work Turn 的只读发现入口
 *
 * 页面在上一轮结束后用它确认宿主是否已为同一 Session 启动新的 Turn。
 * 只读取持久 Turn 身份与状态，不领取/消费输入、不启动 Turn、不触发恢复或 lease 迁移。
 */

import { runWorkspaceSessionRoute } from "@/lib/workspace-host/workspace-session-route";
import { workSessionErrorResponse } from "@/lib/workspace-host/work-session-error";

export const runtime = "nodejs";

/** GET /api/workspaces/:workspaceId/sessions/:sessionId/turn-state */
export async function GET(request: Request, context: { params: Promise<{ workspaceId: string; sessionId: string }> }) {
  return runWorkspaceSessionRoute(context.params, async function readTurnState(workspace, sessionId) {
    const ports = workspace.compositionRoot.getRuntimePorts();
    if (!ports) return workSessionErrorResponse("WORKSPACE_SESSION_FAILED");
    const requested = new URL(request.url).searchParams.get("turnId");
    if (requested && !/^[A-Za-z0-9_-]{1,128}$/.test(requested)) return workSessionErrorResponse("INVALID_SESSION_REQUEST");
    const turn = requested ? await ports.turnStore.get(requested) : await ports.turnStore.getLatest(sessionId);
    if (turn && turn.sessionId !== sessionId) return workSessionErrorResponse("TURN_NOT_FOUND");
    const checkpoint = requested && turn ? await ports.checkpointStore.getByTurn(sessionId, turn.id) : undefined;
    const interrupted=turn?.status==="interrupted" && checkpoint && ["interrupted","interrupted_recoverable"].includes(checkpoint.status);
    const activeJobs=interrupted && (await ports.jobStore.listBySession(sessionId)).some(function active(job){return job.turnId===requested && ["starting","running","stopping"].includes(job.status);});
    const confirmed=interrupted && !activeJobs && workspace.turnHost?.status(turn.id)?.state!=="running";
    // 已停止仅说明执行结束；继续资格还需由原宿主及 Core 的最新恢复状态确认。
    const record=confirmed ? workspace.turnHost?.status(turn.id) : undefined;
    const execution=record?.sessionId===sessionId && record.state==="settled" ? await workspace.runtime.turns.getExecutionState({sessionId}) : undefined;
    const recovery=record?.interruptedSeq!==undefined && record.interruptedSeq===execution?.lastSeq && execution.turnId===requested && execution.execution==="inactive" && (!execution.executionHost || execution.executionHost==="web-work-v1")
      ? await workspace.runtime.turns.getRecoverableState({sessionId}) : undefined;
    const canContinue=recovery?.turnId===turn?.id && recovery?.sessionId===sessionId &&
      recovery.lastSeq===record?.interruptedSeq && recovery.execution==="inactive" && recovery.status==="interrupted_recoverable" && recovery.recoverable && recovery.termination?.recoverable!==false;
    return Response.json({ ...(confirmed ? {canContinue:Boolean(canContinue)} : {}),turnId: turn?.id ?? null, status: turn?.status ?? null, ...(turn?.completedAt ? {completedAt:turn.completedAt} : {}), ...(requested ? { cancellation: confirmed ? "confirmed" : "pending" } : {}) });
  });
}
