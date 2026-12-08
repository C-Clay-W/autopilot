/** Work 处理器只能由已校验 Workspace 的 canonical Route 调用。 */
import { toWorkSessionErrorResponse } from "@/lib/workspace-host/work-session-error";
import { rejectUnscopedWorkRequest } from "@/lib/workspace-host/work-route-boundary";
/**
 * GET /api/sessions/:id — 取某会话全部消息（含首行 meta）
 * DELETE /api/sessions/:id — 删除会话文件
 */

import { reconcilePresentationApprovals } from "@autopilot-agent/presentation";
import { NextResponse } from "next/server";
import { toSessionMessages, toSessionMeta, getSessionMeta, deleteSession, requireSession } from "@/lib/session-store";
import {validWorkPath} from "../../../../../desktop/src/shared/work/work-file-path";
import {stoppedInput} from "@/lib/workspace-host/work-stopped-input";
import { workModelChanges } from "@/lib/runtime-host/work-model-changes";
import { loadCore } from "@/lib/core-loader";
import { getSharedWebRuntime } from "@/lib/composition-root";

import { projectEvents } from "@/lib/runtime-host/web-message-projection";
import { replayWebPresentation } from "@/lib/runtime-host/web-presentation-adapter";
import { readWebCreatedThreads, restoreWebThreadPrompts } from "@/lib/runtime-host/web-thread-presentation";
import type { WebSessionMessageDto } from "@/lib/runtime-host/web-ui-dto";
import { getWorkspaceRequestContext } from "@/lib/workspace-host/web-workspace-session";
import { inheritedWorkLine } from "../../../../../desktop/src/worker/work-fork-history";
import type { WebForkWithEdits } from "@/lib/runtime-host/web-fork-edits";
import { restoreWebInputPresentation } from "@/lib/runtime-host/web-input-presentation";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const rejected = rejectUnscopedWorkRequest();
  if (rejected) return rejected;
  try {
    const { id } = await params;
    const runtime = await getSharedWebRuntime();
    const session = await requireSession(runtime, id);
    const meta = toSessionMeta(session);
    const context = getWorkspaceRequestContext();
    const ports = context?.compositionRoot?.getRuntimePorts?.();
    const cachedMessages = toSessionMessages(session);
    const messages = ports ? await restoreWebThreadPrompts(ports, id, cachedMessages) : cachedMessages;
    const inputs = await runtime.inbox.list({ sessionId: id });
    const queuedTurns = new Map(inputs.filter(function queued(input) { return input.delivery === "queue" && input.status === "consumed"; }).map(function key(input) { return [`input:${input.inputId}`, input.turnId]; }));
    const steerInputIds = new Set(inputs.filter(function steer(input) { return input.delivery === "steer"; }).map(function identity(input) { return `input:${input.inputId}`; }));
    const publicMessages: WebSessionMessageDto[] = messages.filter(function unique(message) { return !message.clientRecordId || !steerInputIds.has(message.clientRecordId); }).map((message) => ({
      ...message,
      turnId: message.role === "user" && message.clientRecordId ? queuedTurns.get(message.clientRecordId) ?? message.turnId : message.turnId,
      attachments: message.attachments?.map(({ id: attachmentId, name, mimeType }) => ({ id: attachmentId, name, mimeType })),
    }));
    const state = await runtime.turns.getState({ sessionId: id });
    const checkpoint = state.checkpoint;
    const {contextUsage,turnUsage}=await runtime.turns.getUsageSnapshot({sessionId:id});
    // queue 已有真实 persistUserMessage，历史沿用普通用户气泡；只补从未写入该投影的 steer。
    let presentation = restoreWebInputPresentation(replayWebPresentation(state.events), state.events, inputs.filter(function steer(input) { return input.delivery === "steer"; }));
    const recoverable = state.readOnlyReason || !checkpoint || checkpoint.status==="completed" ? null : await runtime.turns.getRecoverableState({ sessionId: id });
    const executionState = await runtime.turns.getExecutionState({ sessionId: id });
    const execution = executionState ? { turnId: executionState.turnId, status: executionState.status, execution: executionState.execution, waiting: executionState.waiting, result: executionState.result, interactionState: executionState.interaction?.state, continuation: executionState.continuation, lastSeq: executionState.lastSeq } : null;
    if (executionState) { meta.runtimeStatus = executionState.status; meta.activeTurnId = executionState.execution === "active" ? executionState.turnId : undefined; }
    presentation = { ...presentation, items: presentation.items.map(function currentQuestion(item) {
      if (item.kind !== "user_question") return item;
      const current = executionState?.waiting === "user_input" && item.turnId === executionState.turnId && item.requestId === executionState.interaction?.question?.requestId;
      if (current && executionState.interaction?.question) return { ...item, questions: executionState.interaction.question.questions, state: executionState.interaction.state === "decided" ? "answered" as const : "required" as const };
      return item.state === "required" ? { ...item, state: "cancelled" as const } : item;
    }) };
    presentation = reconcilePresentationApprovals(presentation, recoverable?.status === "awaiting_approval" && recoverable.interactionState === "pending" ? recoverable.approval?.approvalId : undefined);
    /** 合成容器只使用同一 Turn 的持久启动/首事件时间，刷新不会改变来源顺序。 */
    function turnCreatedAt(turnId: string): number {
      return Date.parse(presentation.turnStartedAt?.[turnId] ?? state.events.find(function source(event) { return event.turnId === turnId; })?.timestamp ?? "") || 0;
    }
    const shouldExposeAgent = recoverable && (
      recoverable.status === "awaiting_approval"
      || recoverable.status === "awaiting_user_input"
      || recoverable.status === "interrupted_recoverable"
      || recoverable.status === "limit_reached"
      || (recoverable.status === "failed" && Boolean(recoverable.termination?.reason))
    );
    const agent = !state.readOnlyReason && shouldExposeAgent
      ? { turnId: recoverable.turnId, status: recoverable.status, recoverable: recoverable.recoverable, approvalId: recoverable.approval?.approvalId, termination: recoverable.termination, execution: recoverable.execution, interactionState: recoverable.interactionState, warning: recoverable.warning, requestId: recoverable.status === "awaiting_user_input" ? executionState?.interaction?.requestId ?? executionState?.continuation?.requestId : undefined, continuation: executionState?.interaction?.continuation ?? executionState?.continuation }
      : undefined;
    if (checkpoint && !state.readOnlyReason && recoverable?.status === "awaiting_approval" && !publicMessages.some(function hasAssistant(message) { return message.role === "assistant" && message.turnId === recoverable.turnId; })) {
      const projection = projectEvents(state.events);
      publicMessages.push({
        type: "message",
        id: `agent-turn-${checkpoint.turnId}`,
        role: "assistant",
        turnId: checkpoint.turnId,
        content: projection.answer,
        attachments: [],
        sources: projection.sources.length ? projection.sources : undefined,
        editDiffs: projection.editDiffs.length ? projection.editDiffs : undefined,
        processSteps: projection.processSteps.length ? projection.processSteps : undefined,
        turnSegments: projection.turnSegments.length ? projection.turnSegments : undefined,
        createdAt: turnCreatedAt(checkpoint.turnId),
      });
    }
    // Session 展示消息是可删除 cache；旧快照曾覆盖 assistant cache 时，仍按 transcript 的同一 Presentation 补回 Turn 容器。
    const assistantTurnIds = new Set(publicMessages.filter((message) => message.role === "assistant" && message.turnId).map((message) => message.turnId));
    for (const item of presentation.items) {
      if (!("turnId" in item) || !["assistant_answer", "input_notice", "todo", "turn_summary"].includes(item.kind) || assistantTurnIds.has(item.turnId)) continue;
      publicMessages.push({
        type: "message",
        id: `agent-turn-${item.turnId}`,
        role: "assistant",
        turnId: item.turnId,
        content: "",
        attachments: [],
        createdAt: turnCreatedAt(item.turnId),
      });
      assistantTurnIds.add(item.turnId);
    }
    // 仅在上一轮已成功完成时允许页面自动领取遗留输入；失败或中断必须保留给用户显式处理。
    const stoppedByPrompt=messages.some(function stop(message){return message.clientRecordId?.startsWith("stop-result:"+checkpoint?.turnId+":");});
    const canAutoStartNext = !stoppedByPrompt && !state.readOnlyReason && checkpoint?.status === "completed";
    const consumedInputIds = new Set(checkpoint?.consumedInputIds ?? []);
    const pendingInputs = inputs.filter((input) => !(executionState?.result==="interrupted" && (input.turnId===executionState.turnId || !input.turnId)) && (input.status === "pending" || input.status === "claimed") && !consumedInputIds.has(input.inputId)).map((input) => ({
      inputId: input.inputId,
      clientMessageId: input.clientMessageId,
      delivery: input.delivery,
      status: input.status,
      fileMentions:input.fileMentions,content: input.displayContent??input.content,
      attachmentCount: input.attachments.length,
      skillCount: input.selectedSkills.length,
      createdAt: input.createdAt,
    }));
    /** 读取分叉会话继承的消息及冻结修改。 */
    async function inheritedMessages(){
      if (!session.forkSource) return [];
      if (!ports) throw new Error("WORK_FORK_NOT_READY");
      const snapshot = await loadCore().readScopedForkSnapshot(ports, id) as WebForkWithEdits | null;
      if (!snapshot) throw new Error("WORK_FORK_NOT_READY");
      const ends = new Set(snapshot.anchors.map(function endpoint(anchor) { return anchor.historyEnd - 1; }));
      const embedded = new Set<string>();
      const rows = snapshot.history.map(function restore(row,index) {
        const forkTurnId=ends.has(index)?row.turnId:undefined;
        const reply=row.role==="assistant"?inheritedWorkLine(snapshot,{...row,forkTurnId}):undefined;
        for(const step of reply?.process??[])if(step.prompt?.id)embedded.add(step.prompt.id);
        return {...row,content:reply?.content??row.content,selectedSkills:row.skillMentions?.map(function label(m){return {skillRef:m.skillRef,mention:{start:m.start,label:m.label}};}),
          inherited:true,frozenEdits:reply?.frozenPatch??reply?.diff,forkTurnId,turnId:undefined,
          frozenReply:reply?{process:reply.process,status:reply.status,terminal:reply.terminal,durationMs:reply.durationMs,stopSource:reply.stopSource}:undefined,
          attachments:row.attachments?.map(function publicAsset({id,name,mimeType}) { return {id,name,mimeType}; })};
      });
      return rows.filter(function visible(row){return !embedded.has(row.id);});
    }
    const inherited = await inheritedMessages();
    const editable=!state.readOnlyReason && executionState?.execution==="inactive" && !executionState.waiting ? stoppedInput(cachedMessages,inputs,state.turn?.id,state.turn?.status,state.events):undefined;
    const extra=editable && !publicMessages.some(function exists(m){return m.id===editable.id;})?[{...editable,editableAfterStop:true,attachments:editable.attachments?.map(function safe({id,name,mimeType}){return {id,name,mimeType};})}]:[];
    const manualStops = new Set(messages.flatMap(function marker(row) {
      return row.clientRecordId?.startsWith("manual-stop:") ? [row.clientRecordId] : [];
    }));
    const stoppedTurns = new Map<string, boolean>();
    for (const { event, turnId, seq } of state.events) {
      if (event.type === "turn_interrupted") stoppedTurns.set(turnId, manualStops.has("manual-stop:" + turnId + ":" + seq));
      else if (event.type === "turn_started" || event.type === "turn_completed" || event.type === "turn_failed" || event.type === "turn_limit_reached") stoppedTurns.delete(turnId);
    }
    const artifacts=new Map<string,Set<string>>();
    if(ports?.fileMutationStore)for(const mutation of await ports.fileMutationStore.listBySession(id).catch(function unavailable(){return [];})){
      const path=mutation.path.replace(/\\/g,"/");
      if(mutation.sessionId!==id || mutation.status!=="applied" || mutation.operation==="undo" || mutation.beforeSha===mutation.afterSha || !validWorkPath(path))continue;
      const paths=artifacts.get(mutation.turnId)??new Set<string>();paths.add(path);artifacts.set(mutation.turnId,paths);
    }
    const changes=ports ? await workModelChanges(ports,id) : new Map<string,string>();
    if (ports && context) {
      const created = await readWebCreatedThreads(ports, context, id, state.events);
      for (const row of publicMessages) if (row.role === "assistant" && row.turnId && created.has(row.turnId)) row.createdThreads = created.get(row.turnId);
    }
    return NextResponse.json({ meta, messages: [...inherited,...publicMessages.map(function annotate(row){if(row.role==="assistant" && row.turnId){if(artifacts.has(row.turnId))row.artifacts=[...artifacts.get(row.turnId)!];row.manualStop=stoppedTurns.get(row.turnId);}if(row.id===editable?.id)return {...row,editableAfterStop:true};return row.role==="assistant" && row.turnId && changes.has(row.turnId) ? {...row,modelChange:changes.get(row.turnId)} : row;}),...extra], presentation, agent, canAutoStartNext, pendingInputs, readOnlyReason: state.readOnlyReason, contextUsage, turnUsage, execution });
  } catch (err) {
    return toWorkSessionErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const rejected = rejectUnscopedWorkRequest();
  if (rejected) return rejected;
  try {
    const { id } = await params;
    const runtime = await getSharedWebRuntime();
    await getSessionMeta(runtime, id);
    const execution = await runtime.turns.getExecutionState({sessionId:id});
    if (execution && (execution.execution !== "inactive" || execution.waiting || !execution.result || execution.executionHost && execution.executionHost !== "web-work-v1")) {
      return NextResponse.json({error:"会话仍有活动或待确认的执行，无法删除"}, {status:409});
    }
    const deleted = await deleteSession(runtime, id);
    if (!deleted) return NextResponse.json({ error: "会话不存在" }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toWorkSessionErrorResponse(err);
  }
}
