/** Work 处理器只能由已校验 Workspace 的 canonical Route 调用。 */
import { readRequestObject } from "@/lib/runtime-host/web-http-error";
import { toWorkSessionErrorResponse, workSessionErrorResponse } from "@/lib/workspace-host/work-session-error";
import { rejectUnscopedWorkRequest } from "@/lib/workspace-host/work-route-boundary";
/**
 * POST /api/sessions/:id/cancel：立即中止当前进程内的模型、工具与子进程取消树。
 */
import { NextResponse } from "next/server";
import { getWorkspaceRequestContext } from "@/lib/workspace-host/web-workspace-session";
import { cancelActiveTurn, hasActiveTurn } from "@/lib/agent-turn-store";
import { stopTurnJobs } from "@/lib/workspace-host/web-turn-host";
import { appendMessage, getSessionMessages, getSessionMeta } from "@/lib/session-store";
import { getSharedWebRuntime } from "@/lib/composition-root";

/** 取消精确Turn的本地执行体，远端任务通过既有owner控制协议请求并等待真实收尾。 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const rejected = rejectUnscopedWorkRequest();
  if (rejected) return rejected;
  try {
    const { id } = await params;
    const body = await readRequestObject(request, "INVALID_SESSION_REQUEST") as { turnId?: string };
    if (typeof body.turnId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.turnId)) return NextResponse.json({ error: "请提供 turnId" }, { status: 400 });
    const runtime = await getSharedWebRuntime();
    await getSessionMeta(runtime, id);
    const state = await runtime.turns.getState({ sessionId: id, turnId: body.turnId });
    if ((await runtime.turns.getExecutionState({sessionId:id}))?.turnId!==body.turnId) return workSessionErrorResponse("TURN_NOT_CANCELLABLE");
    if (!state.turn) return workSessionErrorResponse("TURN_NOT_FOUND");
    const status = state.checkpoint?.status ?? state.turn.status;
    if (!state.checkpoint || state.turn.status==="interrupted" || status === "completed" || status === "failed" || status === "limit_reached") {
      return workSessionErrorResponse("TURN_NOT_CANCELLABLE");
    }
    const stoppingTurn=state.turn;
    const lastInput=(await runtime.inbox.list({sessionId:id})).at(-1);
    const ownedInput=lastInput && (lastInput.turnId===stoppingTurn.id || !lastInput.turnId && Date.parse(lastInput.createdAt)>=stoppingTurn.startedAt);
    const prompt=(await getSessionMessages(runtime,id)).findLast(function own(m){return m.role==="user" && !m.origin && m.turnId===stoppingTurn.id;});
    const editableMessageId=ownedInput ? lastInput.status==="pending" && lastInput.origin?.kind!=="thread" ? "input:"+lastInput.inputId : undefined : prompt?.id;
    const coreOwned = state.turn.status === "running" && await runtime.turns.cancelLocalExecution?.({ sessionId: id, turnId: body.turnId });
    const local = hasActiveTurn(id, body.turnId) || coreOwned;
    const threadHost = getWorkspaceRequestContext()?.threadHost;
    let aborted = Boolean(coreOwned);
    if (!local && state.turn.status === "running") {
      // 另一个Runner持有执行体时，仅通过既有控制意图请求实际owner停止。
      if (!threadHost) return NextResponse.json({ error: "执行宿主尚未确认停止", turnId: body.turnId, cancellation: "pending" }, { status: 202 });
      const facade = threadHost.facade();
      const membership = await facade.groupOf({ protocolVersion: 1, threadId: id });
      if (!membership.group) return NextResponse.json({ error: "执行宿主尚未确认停止", turnId: body.turnId, cancellation: "pending" }, { status: 202 });
      threadHost.ensureStarted();
      await facade.interrupt({ protocolVersion: 1, groupId: membership.group.groupId, threadId: id, expectedTurnId: body.turnId, requestId: `web-cancel-${body.turnId}` });
      threadHost.kick();
    } else {
      aborted = cancelActiveTurn(id, body.turnId) || Boolean(coreOwned);
      if (!coreOwned) await runtime.turns.cancel({ sessionId: id, turnId: body.turnId });
    }
    // 等待原执行协调器把 turn_interrupted 和 checkpoint 持久化，避免前端紧接 continue 读到 running。
    const turnId=body.turnId;
    const host=getWorkspaceRequestContext()?.turnHost;
    /** 对原 Turn 的持久终态和作业收尾做二次确认，短超时后继续等待同一宿主。 */
    async function confirmStop(){
      const deadline=Date.now()+2000;
      do {
        const latest=await runtime.turns.getExecutionState({sessionId:id});
        if(latest?.turnId!==turnId)return false;
        if(latest.execution==="inactive" && !latest.waiting && latest.result){
          if(latest.result!=="interrupted")return false;
          break;
        }
        if(Date.now()>=deadline)return false;
        await new Promise<void>(function tick(resolve){setTimeout(resolve,100);});
      }while(true);
      const ports=getWorkspaceRequestContext()?.compositionRoot.getRuntimePorts?.();
      if(ports){
        await stopTurnJobs(runtime,ports,id,turnId);
        await ports.threadStore.withSessionLock(id,async function recordManualStop(){
          const events=await ports.transcriptStore.getEvents(id);
          const end=events.findLast(function interrupted(e){return e.turnId===turnId && e.event.type==="turn_interrupted";});
          if(!end)return;
          const clientRecordId="manual-stop:"+turnId+":"+end.seq;
          if(!(await getSessionMessages(runtime,id)).some(function saved(m){return m.clientRecordId===clientRecordId;})){
            await appendMessage(runtime,id,{role:"assistant",content:"任务已停止（手动停止）",editableMessageId,clientRecordId});
          }
        });
      }
      return true;
    }
    if(await confirmStop())return NextResponse.json({ok:true,aborted,turnId});
    if(local && host?.status(turnId)?.state==="running"){
      void host.waitSettled(turnId).then(async function finish(stopped){if(stopped)await confirmStop();}).catch(function pending(){});
    }
    return NextResponse.json({error:"停止请求已发送，等待执行宿主确认",turnId,cancellation:"pending"},{status:202});
  } catch (error) {
    return toWorkSessionErrorResponse(error);
  }
}
