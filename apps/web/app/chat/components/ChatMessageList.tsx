/** ChatMessageList.tsx — 消息容器、空态、上传进度与断连/滚动提示的纯展示；单条消息委托 ChatMessageItem 渲染。 */
"use client";

import { Fragment, memo, useEffect, useState, useLayoutEffect, useRef, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from "react";
import PinnedSkillsBar from "./PinnedSkillsBar";
import KnowledgeIngestProgress from "./KnowledgeIngestProgress";
import ActivityIndicator from "./ActivityIndicator";
import ChatMessageItem from "./ChatMessageItem";
import WorkTimelineDivider from "./WorkTimelineDivider";
import type { UiContinuation } from "./interactive-ui/continue-chat";
import type { ProcessStep } from "./process-step";
import type { UserQuestionAnswerDraft } from "./AskUserQuestionCard";
import type { AgentPresentationState, ApprovalItem, UserQuestionItem } from "@autopilot-agent/presentation";
import type { ChatRetrievalMode } from "@autopilot-agent/core";
import type { Message, SourceItem } from "../chat-page-types";
import type { WorkPreviewViewProps } from "../work-preview-state";
import type { WebSessionPinnedSkill as SessionPinnedSkill } from "@/lib/runtime-host/web-ui-dto";
import type { WebActivityState } from "@/lib/runtime-host/web-activity";
import type { AgentStorageQuotaView } from "./StorageQuotaPanel";
import type { WorkspaceSummary } from "../session-task-context";
import { recordWebPerformanceDiagnostic } from "@/lib/runtime-host/web-performance-diagnostics";
import {sessionApiUrl} from "../conversation-target";
import { getTurnPresentationMessageIds } from "../chat-message-state";

interface ChatMessageListProps {
  promptRail?:boolean;
  jumpToReading?:(target:HTMLElement)=>void;
  compactingTurnId?: string;
  initialError?:ReactNode;
  uiContinuation?: UiContinuation;
  isChat: boolean;
  messages: Message[];
  sessionId: string;
  loading: boolean;
  submissionActivity: "answer" | "upload";
  currentRetrieval: ChatRetrievalMode;
  knowledgeProgress: ProcessStep[];
  pinnedSkills: SessionPinnedSkill[];
  getSkillDisplayName: (skillRef: string) => string;
  togglePinnedSkill: (skillRef: string) => void;
  storageQuota: AgentStorageQuotaView | undefined;
  setStorageQuotaPanelOpen: Dispatch<SetStateAction<boolean>>;
  presentation: AgentPresentationState;
  refreshTransport: () => Promise<void>;
  isPinned: boolean;
  unreadCount: number;
  showLatest: () => void;
  pendingApproval: ApprovalItem | undefined;
  pendingUserQuestion: UserQuestionItem | undefined;
  focusPendingApproval: () => void;
  focusPendingUserQuestion: () => void;
  containerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  handleScroll: () => void;
  workspaceId: string;
  workspace: WorkspaceSummary | undefined;
  canWrite: boolean;
  showProcess: boolean;
  renderEvidence: (sources?: SourceItem[]) => ReactNode;
  activity: WebActivityState | undefined;
  setRequestedJobId: Dispatch<SetStateAction<string | undefined>>;
  handleApproval: (messageId: string, approval: ApprovalItem, decision: "allow_once" | "allow_session" | "allow_workspace" | "deny") => Promise<void>;
  handleUserQuestion: (messageId: string, question: UserQuestionItem, answers: UserQuestionAnswerDraft[]) => Promise<void>;
  cancelCurrentTurn: () => Promise<void>;
  handleContinueTurn: (messageId: string) => Promise<void>;
  /** 停止请求在途：继续入口显示忙状态，避免服务端未确认停止时抢跑（H2）。 */
  stopping: boolean;
  editingPrompt: { messageId: string; content: string } | null;
  setEditingPrompt: Dispatch<SetStateAction<{ messageId: string; content: string } | null>>;
  handleResendEditedPrompt: () => void;
  handleCopyMessage: (messageId: string, content: string, label: "Prompt" | "回复") => Promise<void>;
  copiedMessageId: string | null;
  handleEditPrompt: (messageId: string, content: string) => void;
  setSelectedImage: Dispatch<SetStateAction<{ url: string; alt: string } | null>>;
  readOnlyReason: string | undefined;
  /** Work 内置预览接线；未传（Chat）时沿用原链接弹窗行为。 */
  workPreview?: WorkPreviewViewProps;
}

/** 渲染消息滚动容器与浮动提示；所有状态与动作由装配层注入。 */
function ChatMessageList({ promptRail,jumpToReading,compactingTurnId, initialError, isChat, messages, sessionId, loading, submissionActivity, currentRetrieval, knowledgeProgress, pinnedSkills, getSkillDisplayName, togglePinnedSkill, storageQuota, setStorageQuotaPanelOpen, presentation, refreshTransport, isPinned, unreadCount, showLatest, pendingApproval, pendingUserQuestion, focusPendingApproval, focusPendingUserQuestion, containerRef, contentRef, handleScroll, workspaceId, workspace, canWrite, showProcess, renderEvidence, activity, setRequestedJobId, handleApproval, handleUserQuestion, cancelCurrentTurn, handleContinueTurn, stopping, editingPrompt, setEditingPrompt, handleResendEditedPrompt, handleCopyMessage, copiedMessageId, handleEditPrompt, setSelectedImage, readOnlyReason, workPreview, uiContinuation }: ChatMessageListProps) {
  const modelChanges=new Map<string,string>();
  let prompt:Message|undefined;
  for(const message of messages){
    if(message.role==="user" && !prompt && !message.clientRecordId?.startsWith("input:"))prompt=message;
    if(message.role!=="assistant" || !message.turnId)continue;
    if(prompt && message.modelChange)modelChanges.set(prompt.id,message.modelChange);
    prompt=undefined;
  }
  const [eligible,setEligible]=useState<{sessionId:string;ids:Set<string>}>();
  const completed=presentation.items.flatMap(function completion(item){return item.kind==="turn_summary" && item.state==="completed"?[item.turnId]:[];}).join("|");
  /** 只在终点集合变化时更新资格；流式分片保持现有按钮。 */
  function loadForkPoints(){
    if(isChat || !sessionId || !completed || readOnlyReason)return;
    const abort=new AbortController();
    async function load(){
      let cursor:number|undefined;
      const ids=new Set<string>();
      do{
        const res=await fetch(sessionApiUrl(workspaceId,sessionId,"/fork?cursor="+(cursor??0))!,{signal:abort.signal,cache:"no-store"});
        if(!res.ok)return;
        const page=await res.json();for(const point of page.items)ids.add(point.turnId);cursor=page.nextCursor;
      }while(cursor!==undefined);
      if(!abort.signal.aborted)setEligible({sessionId,ids});
    }
    void load().catch(function unavailable(){});
    return function leave(){abort.abort();};
  }
  useEffect(loadForkPoints,[isChat,sessionId,workspaceId,completed,readOnlyReason]);
  const previousPresentationRef = useRef(presentation);
  useLayoutEffect(function recordPresentationCommit() {
    if (previousPresentationRef.current === presentation) return;
    previousPresentationRef.current = presentation;
    recordWebPerformanceDiagnostic("presentation_commit", "presentation");
  }, [presentation]);

  const [marks,setMarks]=useState<{id:string;preview:string}[]>([]);
  const [preview,setPreview]=useState<string>();
  /** 从实际可见时间线读取提示词顺序，包括继承过程和已消费的引导。 */
  function observePromptMarks(){
    const content=contentRef.current;
    if(!promptRail || !content)return;
    function collect(){
      const next=Array.from(content!.querySelectorAll<HTMLElement>("[data-work-prompt]"),function mark(node){
        return {id:node.dataset.workPrompt!,preview:(node.dataset.promptPreview??"").slice(0,120)};
      });
      setMarks(function changed(old){return old.length===next.length && old.every(function same(m,i){return m.id===next[i].id && m.preview===next[i].preview;})?old:next;});
    }
    collect();
    const observer=new MutationObserver(function added(records){
      if(records.some(function relevant(r){return r.type==="attributes" || [...r.addedNodes,...r.removedNodes].some(function prompt(n){return n instanceof HTMLElement && (n.hasAttribute("data-work-prompt") || !!n.querySelector("[data-work-prompt]"));});}))collect();
    });
    observer.observe(content,{subtree:true,childList:true,attributes:true,attributeFilter:["data-work-prompt","data-prompt-preview"]});
    return function leave(){observer.disconnect();};
  }
  useLayoutEffect(observePromptMarks,[promptRail,sessionId,contentRef]);
  const turnPresentationMessageIds = getTurnPresentationMessageIds(messages);
  return (
    <div className="relative flex min-h-0 flex-1">
      {promptRail && marks.length>0 && <nav aria-label="对话定位" className="max-h-full w-5 shrink-0 self-center overflow-y-auto" onMouseLeave={function hide(){setPreview(undefined);}} onBlur={function hide(){setPreview(undefined);}}>
        {marks.map(function mark(m){return <button type="button" key={m.id} aria-label={m.preview || "图片提示词"} className="block h-3 w-full text-xs leading-3 text-muted hover:text-ink focus-visible:text-ink" onMouseEnter={function show(){setPreview(m.preview);}} onFocus={function show(){setPreview(m.preview);}} onClick={function jump(){
          const target=contentRef.current?.querySelector<HTMLElement>('[data-work-prompt="'+CSS.escape(m.id)+'"]');
          if(target)jumpToReading?.(target);
        }}>―</button>;})}
      </nav>}
      {promptRail && preview && <p role="tooltip" className="pointer-events-none absolute left-6 top-1/2 z-20 w-56 max-w-[65%] -translate-y-1/2 whitespace-pre-wrap break-words border border-ink bg-card p-2 text-xs">{preview}</p>}
      <div ref={containerRef} onScroll={handleScroll} tabIndex={isChat?undefined:0} className={"h-full min-w-0 flex-1 overflow-y-auto px-4 py-6 "+(isChat?"":"[overflow-anchor:none] [scrollbar-gutter:stable] [scrollbar-color:transparent_transparent] data-[scrolling=true]:[scrollbar-color:var(--ink)_transparent] [&::-webkit-scrollbar-thumb]:bg-transparent data-[scrolling=true]:[&::-webkit-scrollbar-thumb]:bg-ink")} aria-label="对话消息">
        <div ref={contentRef} className="max-w-3xl mx-auto space-y-6 pb-10">
        {!isChat && <PinnedSkillsBar skills={pinnedSkills.map((skill) => ({ skillRef: skill.skillRef, name: getSkillDisplayName(skill.skillRef) }))} onUnpin={togglePinnedSkill} />}
        {!isChat && storageQuota && storageQuota.status !== "healthy" && (
          <button type="button" onClick={() => setStorageQuotaPanelOpen(true)} className="w-full border-l-4 border-accent bg-accent/10 px-3 py-2 text-left text-xs hover:bg-accent/20">
            Agent 存储已使用 {(storageQuota.usedBytes / 1024 / 1024 / 1024).toFixed(2)} / {(storageQuota.hardLimit / 1024 / 1024 / 1024).toFixed(2)} GB；{storageQuota.status === "warning" ? "接近上限，点击查看回收策略。" : "已达到上限，非必要长期记忆写入会被拒绝。"}
          </button>
        )}
        {messages.length === 0 && !sessionId && (
          <div className="text-center text-muted text-sm mt-20">
            开始新的对话
          </div>
        )}
         {messages.length === 0 && sessionId && (
           <div className="text-center text-muted text-sm mt-20">
             {initialError || "继续对话，或发一条新消息"}
           </div>
         )}
         {loading && (submissionActivity === "upload" || !sessionId) && (
           submissionActivity === "upload"
             ? isChat && currentRetrieval === "rag"
               ? <KnowledgeIngestProgress steps={knowledgeProgress.length ? knowledgeProgress : [{ stage: "upload", message: "正在准备上传文件" }]} />
               : isChat
                 ? <p role="status" className="border-2 border-ink bg-card px-4 py-3 text-sm">正在上传临时附件，上传完成后开始问答</p>
                 : <div role="status" className="w-64 max-w-full border-2 border-ink bg-card px-3 py-2 text-sm">
                     <p>正在上传并处理图片</p>
                     <div role="progressbar" aria-label="图片上传处理中" className="mt-2 h-1 overflow-hidden bg-ink/10">
                       <div className="h-full w-1/3 animate-pulse bg-accent motion-reduce:animate-none" />
                     </div>
                   </div>
             : <ActivityIndicator running />
         )}
        {messages.map((msg) => (<Fragment key={msg.id}>
          {modelChanges.has(msg.id) && <WorkTimelineDivider>{modelChanges.get(msg.id)}</WorkTimelineDivider>}
          <ChatMessageItem
            key={msg.id}
            msg={msg}
            compacting={compactingTurnId!==undefined && compactingTurnId===msg.turnId}
            forkEligible={eligible?.sessionId===sessionId && !!msg.turnId && eligible.ids.has(msg.turnId)}
            showTurnPresentation={!msg.turnId || turnPresentationMessageIds.has(msg.id)}
            workspaceId={workspaceId}
            workspace={workspace}
            sessionId={sessionId}
            isChat={isChat}
            currentRetrieval={currentRetrieval}
            presentation={presentation}
            showProcess={showProcess}
            renderEvidence={renderEvidence}
            loading={loading}
            canWrite={canWrite}
            readOnlyReason={readOnlyReason}
            activity={activity}
            setRequestedJobId={setRequestedJobId}
            handleApproval={handleApproval}
            handleUserQuestion={handleUserQuestion}
            cancelCurrentTurn={cancelCurrentTurn}
            handleContinueTurn={handleContinueTurn}
            stopping={stopping}
            editingPrompt={editingPrompt}
            setEditingPrompt={setEditingPrompt}
            handleResendEditedPrompt={handleResendEditedPrompt}
            handleCopyMessage={handleCopyMessage}
            copiedMessageId={copiedMessageId}
            handleEditPrompt={handleEditPrompt}
            setSelectedImage={setSelectedImage}
            workPreview={workPreview}
            uiContinuation={uiContinuation}
          />
        </Fragment>))}
        </div>
      </div>
      {presentation.transport === "disconnected" && (
        <div className="absolute bottom-4 right-4 max-w-sm border-2 border-accent bg-card px-3 py-2 text-xs shadow-none" role="status" aria-live="polite">
          <p className="font-semibold">⚠ 连接已断开</p>
          <p className="mt-1 text-muted">任务真实状态尚未确认，请刷新已保存进展。</p>
          <button type="button" onClick={() => void refreshTransport()} className="mt-2 border-2 border-ink px-2 py-1 font-semibold hover:bg-ink hover:text-ink-on-dark">刷新状态</button>
        </div>
      )}
      {presentation.transport === "reconnecting" && (
        <div className="absolute bottom-4 right-4 border-2 border-ink bg-card px-3 py-2 text-xs" role="status" aria-live="polite">正在恢复连接…</div>
      )}
      {!isPinned && (!isChat || unreadCount > 0 || pendingApproval || pendingUserQuestion) && (
        <div className="absolute bottom-4 left-1/2 flex w-[min(24rem,calc(100%-2rem))] -translate-x-1/2 flex-col gap-2 text-xs sm:flex-row sm:items-center sm:justify-center">
          {pendingApproval && (
            <button type="button" onClick={focusPendingApproval} className="border-2 border-accent bg-card px-3 py-2 text-left font-semibold hover:bg-accent hover:text-ink-on-dark">
              ⚠ 任务正在等待你的确认 · 查看
            </button>
          )}
          {pendingUserQuestion && (
            <button type="button" onClick={focusPendingUserQuestion} className="border-2 border-accent bg-card px-3 py-2 text-left font-semibold hover:bg-accent hover:text-ink-on-dark">
              任务正在等待你的回答 · 查看
            </button>
          )}
          {(!isChat || unreadCount > 0) && (
            <button type="button" onClick={showLatest} className="border-2 border-ink bg-card px-3 py-2 font-semibold hover:bg-ink hover:text-ink-on-dark" aria-label={unreadCount?`查看 ${unreadCount} 条新进展`:"返回最新消息"}>
              ↓ {unreadCount?unreadCount+" 条新进展":"返回最新消息"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** 输入字符变化时保持消息树不变；内容、Presentation 或交互边界变化仍会触发更新。 */
function areChatMessageListPropsEqual(previous: ChatMessageListProps, next: ChatMessageListProps): boolean {
  if(previous.promptRail!==next.promptRail || previous.jumpToReading!==next.jumpToReading)return false;
  if(previous.compactingTurnId!==next.compactingTurnId)return false;
  return previous.initialError === next.initialError && previous.isChat === next.isChat
    && previous.messages === next.messages
    && previous.sessionId === next.sessionId
    && previous.loading === next.loading
    && previous.submissionActivity === next.submissionActivity
    && previous.currentRetrieval === next.currentRetrieval
    && previous.knowledgeProgress === next.knowledgeProgress
    && previous.pinnedSkills === next.pinnedSkills
    && previous.getSkillDisplayName === next.getSkillDisplayName
    && previous.storageQuota === next.storageQuota
    && previous.presentation === next.presentation
    && previous.isPinned === next.isPinned
    && previous.unreadCount === next.unreadCount
    && previous.pendingApproval === next.pendingApproval
    && previous.pendingUserQuestion === next.pendingUserQuestion
    && previous.containerRef === next.containerRef
    && previous.contentRef === next.contentRef
    && previous.workspaceId === next.workspaceId
    && previous.workspace === next.workspace
    && previous.canWrite === next.canWrite
    && previous.stopping === next.stopping
    && previous.showProcess === next.showProcess
    && previous.renderEvidence === next.renderEvidence
    && previous.activity === next.activity
    && previous.editingPrompt === next.editingPrompt
  && previous.copiedMessageId === next.copiedMessageId
  && previous.readOnlyReason === next.readOnlyReason
  && previous.workPreview === next.workPreview
  && previous.uiContinuation === next.uiContinuation;
}

export default memo(ChatMessageList, areChatMessageListPropsEqual);
