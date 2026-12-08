/** Work 处理器只能由已校验 Workspace 的 canonical Route 调用。 */
import { readRequestObject, WebRouteError } from "@/lib/runtime-host/web-http-error";
import { toWorkSessionErrorResponse, workSessionErrorResponse } from "@/lib/workspace-host/work-session-error";
import { createNodeSettingsLoader } from "@autopilot-agent/adapters";
import { workModelCatalog } from "@/lib/workspace-host/web-thread-capability";
import { getWorkspaceRequestContext } from "@/lib/workspace-host/web-workspace-session";
import { rejectUnscopedWorkRequest } from "@/lib/workspace-host/work-route-boundary";
/**
 * Work 消息入口：校验与投影在请求内完成，实际 Turn 执行交给 Workspace TurnHost。
 * 页面通过 `GET /api/workspaces/:id/sessions/:sid/stream?turnId=` 观察持久事件。
 */
import {continuesWork} from "../../../../../../desktop/src/shared/work/work-continuation";
import {prepareWorkFiles} from "../../../../../../desktop/src/worker/work-session-files";
import {validWorkPath} from "../../../../../../desktop/src/shared/work/work-file-path";
import {isLocalSettingsRequest} from "@/lib/settings/settings-request-origin";
import {stoppedInput} from "@/lib/workspace-host/work-stopped-input";
import {quotePrompt,replyQuoteDisplay} from "@/lib/work-prompt";
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import type * as Core from "@autopilot-agent/core";
import {
  getSessionMessages,
  getSessionMeta,
  updatePinnedSkills,
  updateSessionPermissionMode,
  type SessionMessage,
} from "@/lib/session-store";
import { resolveSessionImages, type SessionImageAttachment } from "@/lib/session-attachment-store";
import { getDefaultWebCompositionRoot, getSharedWebRuntime, type WebResolvedSelectedSkill, type WebSelectedSkillInput } from "@/lib/composition-root";
import { persistUserMessage } from "@/lib/runtime-host/web-message-projection";
import { requireWorkspaceTurnHost } from "@/lib/workspace-host/web-workspace-session";
import { persistCompactionRecord } from "@/lib/runtime-host/web-compaction-projection";
import { validateWorkJobRequestSource } from "@/lib/workspace-host/web-workspace-jobs";
import { assertTurnAttachments, buildWorkTurnMessages } from "@/lib/workspace-host/web-queued-turn";

type SelectedSkillInput = WebSelectedSkillInput;
type LoadedSelectedSkill = WebResolvedSelectedSkill;
type InputDelivery = "auto" | "steer" | "queue";
type SessionAttachmentRef = Core.InboxAttachmentRef;
type SessionSkillRef = Core.InboxSkillRef;

/** 将 Session 图片附件转换为 durable inbox 的安全引用，不向浏览器回显内部绝对路径。 */
function toSessionAttachmentRefs(attachments: SessionImageAttachment[]): SessionAttachmentRef[] {
  return attachments.map(function toReference(attachment) { return { id: attachment.id, name: attachment.name, mimeType: attachment.mimeType, relativePath: attachment.relativePath, sha256: attachment.sha256, width: attachment.width, height: attachment.height, bytes: attachment.bytes }; });
}

/** 将已加载 Skill 的冻结身份写入 durable inbox，正文继续由受控 catalog 在运行时加载。 */
function toSessionSkillRefs(skills: LoadedSelectedSkill[]): SessionSkillRef[] {
  return skills.map((skill) => ({ skillRef: skill.skillRef, mention:skill.mention, skillId: skill.skillId, contentHash: skill.contentHash, arguments: skill.arguments, pinned: skill.pinned }));
}

export const maxDuration = 120;

/** Reuse only images uploaded immediately before this question, so old images never leak into unrelated follow-ups. */
function getPendingSessionImages(messages: SessionMessage[]): SessionImageAttachment[] {
  const attachments: SessionImageAttachment[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "user" || message.content.trim() || !message.attachments?.length) break;
    attachments.unshift(...message.attachments);
  }
  return attachments;
}

/** 校验浏览器传来的结构化 Skill 引用，路径和正文永远只由服务端 catalog 解析。 */
function parseSelectedSkills(value: unknown,content:string): SelectedSkillInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 5) throw new WebRouteError("INVALID_SESSION_REQUEST");
  const skills = value.map((item) => {
    if (!item || typeof item !== "object") throw new WebRouteError("INVALID_SESSION_REQUEST");
    const selected = item as Record<string, unknown>;
    if (typeof selected.skillRef !== "string" || !/^(repo|user|claude):[a-z0-9-]{1,64}$/.test(selected.skillRef)) throw new WebRouteError("INVALID_SESSION_REQUEST");
    if (selected.arguments !== undefined && (typeof selected.arguments !== "string" || selected.arguments.length > 4_000)) throw new WebRouteError("INVALID_SESSION_REQUEST");
    if (selected.pinned !== undefined && typeof selected.pinned !== "boolean") throw new WebRouteError("INVALID_SESSION_REQUEST");
    const mention=selected.mention as {start:number;label:string}|undefined;
    if(mention!==undefined && (!mention || !Number.isSafeInteger(mention.start) || mention.start<0 || typeof mention.label!=="string" || !mention.label || mention.label.length>128 || !content.startsWith("/"+mention.label,mention.start)))throw new WebRouteError("INVALID_SESSION_REQUEST");
    return { mention,skillRef: selected.skillRef, arguments: selected.arguments as string | undefined, pinned: selected.pinned as boolean | undefined };
  });
  if (new Set(skills.map((skill) => skill.skillRef)).size !== skills.length) throw new WebRouteError("INVALID_SESSION_REQUEST");
  return skills;
}

/** 校验浏览器生成的幂等键，避免重试或多标签页把同一输入重复写入 Session。 */
function parseClientMessageId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{8,128}$/.test(value)) throw new WebRouteError("INVALID_SESSION_REQUEST");
  return value;
}

/** 校验持续输入的投递语义；auto 只在空闲会话时可直接创建 turn。 */
function parseDelivery(value: unknown): InputDelivery {
  if (value === undefined) return "auto";
  if (value === "auto" || value === "steer" || value === "queue") return value;
  throw new WebRouteError("INVALID_SESSION_REQUEST");
}

/** 校验浏览器提交的工具权限模式；缺省保持 ask，未知值拒绝而不是静默放宽。 */
function parsePermissionMode(value: unknown): Core.ToolPermissionMode {
  if (value === undefined) return "ask";
  if (value === "ask" || value === "auto_approve" || value === "full_access") return value;
  throw new WebRouteError("INVALID_SESSION_REQUEST");
}

/** 接收新用户任务；已绑定工作区的任务进入 Agent，只使用任务能力。 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const rejected = rejectUnscopedWorkRequest();
  if (rejected) return rejected;
  try {
    const { id } = await params;
    const body = await readRequestObject(request, "INVALID_SESSION_REQUEST") as Record<string, unknown>;
    const databaseSearchEnabled = body.databaseSearchEnabled === true;
    // Route 只保留 HTTP DTO 与 SSE 投影；Trust 后的 Provider、Context、Skill 与任务能力 都由 Composition Root 装配。
    const compositionRoot = getDefaultWebCompositionRoot();
    const runtime = await getSharedWebRuntime();
    const sessionMeta = await getSessionMeta(runtime, id);
    if (body.operation === "compact") {
      const sourceRejected = validateWorkJobRequestSource(request, true);
      if (sourceRejected) return sourceRejected;
      const ports = getWorkspaceRequestContext()?.compositionRoot.getRuntimePorts?.();
      return ports ? await ports.threadStore.withSessionLock(id, compact) : await compact();
    }
    /** 复用最新持久检查点压缩，并将错误收敛为固定的安全原因。 */
    async function compact() {
      const runtimeState = await runtime.turns.getState({ sessionId: id });
      const checkpoint = runtimeState.checkpoint;
      if (runtimeState.readOnlyReason) return NextResponse.json({ code: "WORK_HISTORY_READ_ONLY" }, { status: 409 });
      if (runtimeState.turn?.status === "running" || checkpoint?.status === "running" || checkpoint?.status === "awaiting_approval" || checkpoint?.status === "awaiting_user_input") {
        return NextResponse.json({ code: "WORK_COMPACT_BUSY" }, { status: 409 });
      }
      const turnId = checkpoint?.turnId;
      if (!turnId || runtimeState.turn?.id !== turnId) return NextResponse.json({ code: "WORK_COMPACT_NO_CHECKPOINT" }, { status: 409 });
      if (body.turnId !== undefined && body.turnId !== turnId) return NextResponse.json({ code: "WORK_COMPACT_STALE" }, { status: 409 });
      const history = await getSessionMessages(runtime, id);
      let compacted: Core.CompactTurnResult;
      try {
        compacted = await runtime.turns.compact({ sessionId: id, turnId, trigger: "manual", signal: request.signal });
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "TURN_ALREADY_RUNNING") return NextResponse.json({ code: "WORK_COMPACT_BUSY" }, { status: 409 });
        if (error && typeof error === "object" && "code" in error && error.code === "INTERACTIVE_TOOL_CONFLICT") return workSessionErrorResponse("WORK_COMPACT_PENDING_TOOL");
        return NextResponse.json({ code: "WORK_COMPACT_FAILED" }, { status: 502 });
      }
      if (compacted.outcome === "skipped") return NextResponse.json({ outcome: compacted.outcome, reason: compacted.reason, contextUsage: compacted.contextUsage });
      // 分割线以 Core 已提交的事件为准，旧 Web 审计投影是兼容记录。
      const record = await persistCompactionRecord(runtime, id, compacted, history, "manual").catch(function unavailable() { return undefined; });
      return NextResponse.json({
        type: "context_compacted",
        compactId: record?.compactId,
        preTokens: compacted.preTokens,
        postTokens: compacted.postTokens,
        outcome: compacted.outcome,
        contextUsage: compacted.contextUsage,
      });
    }
    if (body.operation === "cancel_input") {
      if (typeof body.inputId !== "string") return NextResponse.json({ error: "请提供 inputId" }, { status: 400 });
      if (!(await runtime.inbox.list({sessionId:id})).some(function belongs(row){return row.inputId===body.inputId;})) return NextResponse.json({code:"INVALID_SESSION_REQUEST"},{status:400});
      const cancelled = await runtime.inbox.cancel(body.inputId);
      return NextResponse.json({ cancelled }, { status: cancelled ? 200 : 409 });
    }
    const resend=body.operation==="resend";
    const ports=getWorkspaceRequestContext()?.compositionRoot?.getRuntimePorts?.();
    if(resend){
      if(Object.keys(body).some(function extra(key){return !["operation","messageId","content"].includes(key);}))return NextResponse.json({code:"INVALID_SESSION_REQUEST"},{status:400});
      if(!ports || typeof body.messageId!=="string" || !/^[\w:-]{1,160}$/.test(body.messageId))return NextResponse.json({code:"INVALID_SESSION_REQUEST"},{status:400});
      return await ports.threadStore.withSessionLock(id,submit);
    }
    return ports && body.delivery!=="steer" && body.delivery!=="queue" ? await ports.threadStore.withSessionLock(id,submit) : await submit();
    /** 手停重发在会话锁内复用首轮装配与提交；相同来源只生成一个新轮。 */
    async function submit(){
      const rawMessages = await getSessionMessages(runtime, id);
      const runtimeState = await runtime.turns.getState({ sessionId: id });
      const previousTurnId = runtimeState.checkpoint?.turnId ?? runtimeState.turn?.id;
      const previousStatus = runtimeState.checkpoint?.status ?? runtimeState.turn?.status;
      const sourceId=resend?"resend:"+body.messageId:parseDelivery(body.delivery)==="auto"?"direct:"+parseClientMessageId(body.clientMessageId):undefined;
      const replay=sourceId && rawMessages.find(function sent(m){return m.clientRecordId===sourceId;});
      if(replay && replay.turnId)return NextResponse.json({accepted:true,turnId:replay.turnId},{status:202});
      const execution=resend?await runtime.turns.getExecutionState({sessionId:id}):undefined;
      const original=resend && execution?.execution==="inactive" && !execution.waiting?stoppedInput(rawMessages,await runtime.inbox.list({sessionId:id}),runtimeState.turn?.id,runtimeState.turn?.status,runtimeState.events):undefined;
      if(resend && (!original || original.id!==body.messageId || runtimeState.readOnlyReason || runtimeState.turn?.id!==previousTurnId))return NextResponse.json({code:"WORK_INPUT_EXPIRED"},{status:409});
      const text=typeof body.content==="string"?body.content:"";
      const content=original?quotePrompt(text,replyQuoteDisplay(original.content).quotes):text;
      const clientMessageId = resend ? String(body.messageId) : parseClientMessageId(body.clientMessageId);
      const fileMentions:{path:string;start:number}[]=[];
      if(body.fileMentions!==undefined){
        if(!Array.isArray(body.fileMentions) || body.fileMentions.length>100)throw new WebRouteError("INVALID_SESSION_REQUEST");
        let end=0;
        for(const m of body.fileMentions){
          if(!m || !validWorkPath(m.path) || !Number.isSafeInteger(m.start) || m.start<end || !text.startsWith("@"+m.path,m.start))throw new WebRouteError("INVALID_SESSION_REQUEST");
          fileMentions.push({path:m.path,start:m.start});end=m.start+1+m.path.length;
        }
      }
      const workspace=getWorkspaceRequestContext();
      if(fileMentions.length && (!workspace || !isLocalSettingsRequest(request)))return NextResponse.json({code:"WORK_REQUEST_ORIGIN_INVALID"},{status:403});
      const requestedDelivery = parseDelivery(body.delivery);
      if(requestedDelivery!=="auto"){
        const existing=(await runtime.inbox.list({sessionId:id})).find(function duplicate(row){return row.clientMessageId===clientMessageId;});
        if(existing)return NextResponse.json({accepted:true,inputId:existing.inputId,delivery:existing.delivery,status:existing.status,turnId:existing.turnId},{status:202});
      }
      const prepared=fileMentions.length?await prepareWorkFiles(workspace!.workspaceRoot,content,fileMentions):undefined;
      const modelContent=prepared?.content??content;
      const frozen=prepared?{displayContent:content,fileMentions}:{};
      const permissionMode = parsePermissionMode(body.permissionMode);
      // 权限模式是会话级默认：本轮立即生效，也作为排队输入消费时新 Turn 的缺省。
      if (body.permissionMode !== undefined) await updateSessionPermissionMode(runtime, id, permissionMode);
      if (!content.trim()) return NextResponse.json({ error: "请先输入问题；图片已保存，可在后续提问中按需分析" }, { status: 400 });
      const selectedSkills = original ? (original.selectedSkills??[]).map(function keep(skill){return {...skill,mention:skill.mention && content.startsWith("/"+skill.mention.label,skill.mention.start)?skill.mention:undefined};}) : parseSelectedSkills(body.selectedSkills,content);
      const submittedAttachments = resolveSessionImages(id, original ? original.attachments?.map(function image(a){return a.id;})??[] : body.attachmentIds);
      const attachments = original || submittedAttachments.length ? submittedAttachments : getPendingSessionImages(rawMessages);
      // 本轮没有领取冻结引用，只复用同一数量与体积边界，避免两处各写一套上限。
      assertTurnAttachments(id, original?.id.startsWith("input:") ? (await runtime.inbox.list({sessionId:id})).find(function same(i){return "input:"+i.inputId===original.id;})?.attachments??[] : [], attachments);
      if (previousTurnId && (previousStatus === "running" || previousStatus === "awaiting_approval" || previousStatus === "waiting_approval")) {
        if (body.expectedTurnId !== undefined && body.expectedTurnId !== previousTurnId) return NextResponse.json({code:"active_turn_finished"},{status:409});
        const plainStop=/^(?:请|请你)?(?:现在|立即|先)?(?:暂停|停止|结束)(?:一下)?(?:当前)?(?:任务|执行|工作)?[。！!.\s]*$/u.test(content);
        const afterRecord=/^(?:请|先)?(?:暂停|停止|结束).*(?:记录|小本本|台账)/u.test(content)
          || /^(?:请)?先.*(?:记录|写入|写到|小本本|台账).*(?:再|然后|后)(?:暂停|停止|结束)(?:当前任务|任务)?[。！!.\s]*$/u.test(content);
        const promptStop=requestedDelivery==="steer" && !attachments.length && (plainStop || afterRecord);
        const resolvedSkills = await compositionRoot.resolveSelectedSkills(selectedSkills, sessionMeta.pinnedSkills ?? []);
        if(promptStop){
          if(body.expectedTurnId!==previousTurnId || previousStatus!=="running")return NextResponse.json({code:"TURN_NOT_CANCELLABLE"},{status:409});
          const host=requireWorkspaceTurnHost();
          if(!host.requestPromptStop?.(id,previousTurnId,clientMessageId,content,afterRecord)) return NextResponse.json({code:"TURN_NOT_CANCELLABLE"},{status:409});
          if(plainStop){
            const settled=await host.waitSettled(previousTurnId,2000);
            return NextResponse.json({promptStop:true,turnId:previousTurnId,pending:!settled},{status:settled?200:202});
          }
        }
        const delivery = requestedDelivery === "queue" ? "queue" : "steer";
        const input = delivery === "queue"
          ? await runtime.inbox.post({
            sessionId: id,
            clientMessageId,
            delivery,
            content:modelContent,...frozen,
            attachments: toSessionAttachmentRefs(attachments),
            selectedSkills: toSessionSkillRefs(resolvedSkills.skills),
          })
          : await runtime.turns.steer({
            sessionId: id,
            turnId: previousTurnId,
            clientMessageId,
            delivery,
            content:modelContent,...frozen,
            attachments: toSessionAttachmentRefs(attachments),
            selectedSkills: toSessionSkillRefs(resolvedSkills.skills),
          }).catch(function rejected(error){if(promptStop)requireWorkspaceTurnHost().discardPromptStop?.(previousTurnId,clientMessageId);throw error;});
        return NextResponse.json({ accepted: true, inputId: input.inputId, delivery: input.delivery, status: input.status,notices:prepared?.notices, turnId: previousTurnId }, { status: 202 });
      }
      if (!resend && (previousStatus === "interrupted" || previousStatus === "interrupted_recoverable" || previousStatus === "limit_reached")) {
        return NextResponse.json({ error: "当前任务已暂停；点击「继续执行」恢复，或新建任务", code: "active_turn_paused" }, { status: 409 });
      }
      if (requestedDelivery !== "auto") {
        return NextResponse.json({ error: "前一个任务已经结束，请重新发送当前输入。", code: "active_turn_finished" }, { status: 409 });
      }
      const source=await runtime.sessions.get(id);
      if(source?.forkSource && source.defaultRunConfig?.modelRef){
        const ref=source.defaultRunConfig.modelRef;
        const settings=createNodeSettingsLoader().load(getWorkspaceRequestContext()!.workspaceRoot).settings;
        if(!workModelCatalog(settings).some(function same(m){return ref.provider===m.provider && ref.modelId===m.modelId;}))return NextResponse.json({code:"MODEL_NOT_FOUND"},{status:409});
      }
      const context = await compositionRoot.prepareTurnContext(content);
      const turnId = crypto.randomUUID();
      const resolvedSkills = await compositionRoot.resolveSelectedSkills(selectedSkills, resend?[]:sessionMeta.pinnedSkills ?? [],resend);
      if (!resend && selectedSkills.length) await updatePinnedSkills(runtime, id, resolvedSkills.pinnedSkills);
      const messages = buildWorkTurnMessages({ compositionRoot, content:modelContent, attachments, skills: resolvedSkills.skills });
      /** 持有重发执行权以后才取消原待投递与写入新消息。 */
      async function persistPrompt(){
      if(original?.id.startsWith("input:")){
        const sourceInput=(await runtime.inbox.list({sessionId:id})).find(function same(i){return "input:"+i.inputId===original.id;});
        if(sourceInput?.status==="pending" && !await runtime.inbox.cancel(sourceInput.inputId))throw Object.assign(new Error("TURN_ALREADY_RUNNING"),{code:"TURN_ALREADY_RUNNING"});
      }
      // 历史、默认行为、Context 与 compact 由 Runtime 统一处理；Web 只提交已验证的专属 capability 引用。
      await persistUserMessage(runtime, id, content, attachments,sourceId,turnId,resolvedSkills.skills,fileMentions);

      }
      // 仅在上一轮仍有未完成事项且用户明确续做时沿用原链，宿主仍创建新 Turn。
      let continuationTurnId: string | undefined;
      const previous = rawMessages.findLast(function reply(m){return m.role==="assistant" && !!m.turnId;});
      const record = runtimeState.turn;
      if(!resend && record && previous?.turnId===record.id && !/整项任务已完成[。.!！]?\s*$/u.test(previous.content) && /^(?:那)?(?:为什么不继续|请继续|继续)/u.test(text.trim())){
        const chain=record.todoChainId??record.id;
        const todo=runtimeState.events.findLast(function latest(e){
          return e.sessionId===id && e.event.type==="todo_updated" && (e.event.todoChainId??e.turnId)===chain;
        })?.event;
        if(todo?.type==="todo_updated" && todo.todos.some(function pending(t){return t.status!=="completed";}) &&
          continuesWork(text.trim(),previous.content+" "+todo.todos.map(function name(t){return t.content;}).join(" ")))continuationTurnId=record.id;
      }
      const runConfig: Partial<Core.RunConfig> = {
        ...(body.permissionMode!==undefined?{permissionMode}:{}),
        databaseSearchPolicy: { enabled: databaseSearchEnabled },
      };

      // 普通 Work 统一由 TurnHost 执行：POST 只提交意图并立即回执（Talk-Plan1028 7.17）。
      const startRequest={
        sessionId: id,
        turnId,
        content,
        messages,
        runConfig,
        ...(continuationTurnId?{continuity:{source:"explicit_continuation" as const,previousTurnId:continuationTurnId}}:{}),
        contextBudget: context?.budget,
        initialDiagnostics: [...resolvedSkills.diagnostics,...(prepared?.notices??[])],
        activeSkills: resolvedSkills.skills.map(({ skillId, contentHash }) => ({ skillId, contentHash })),
      };
      const host=requireWorkspaceTurnHost();
      if(host.startPrepared)await host.startPrepared(startRequest,persistPrompt);
      else if(resend)throw new Error("WORKSPACE_SESSION_FAILED");
      else {await persistPrompt();host.start(startRequest);}
      return NextResponse.json({ accepted: true, turnId,notices:prepared?.notices }, { status: 202 });
    }
  } catch (error) {
    return toWorkSessionErrorResponse(error);
  }
}
