/** ChatMessageItem.tsx — 单条消息气泡：附件、诊断、Turn 展示、编辑/复制操作的纯展示接线；动作经 props 注入。 */
"use client";

import { replyQuoteDisplay } from "@/lib/work-prompt";
import {WorkFileActions} from "./work-file-actions";
import { WorkSessionActions } from "./work-session-actions";
import { WorkPrompt } from "./WorkPrompt";
import ForkReply from "./ForkReply";
import Image from "next/image";
import { useContext,memo, type Dispatch, type ReactNode, type SetStateAction } from "react";
import MarkdownRenderer from "../../components/MarkdownRenderer";
import ActivityIndicator from "./ActivityIndicator";
import KnowledgeIngestCard from "./KnowledgeIngestCard";
import KnowledgeIngestProgress from "./KnowledgeIngestProgress";
import FrozenWorkProcess from "./FrozenWorkProcess";
import WorkEditedCard from "./WorkEditedCard";
import WorkTimelineDivider from "./WorkTimelineDivider";
import TurnPresentation from "./TurnPresentation";
import PromptMessage from "./PromptMessage";
import type { UiContinuation } from "./interactive-ui/continue-chat";
import type { UserQuestionAnswerDraft } from "./AskUserQuestionCard";
import { selectAssistantAnswers, type AgentPresentationState, type ApprovalItem, type UserQuestionItem } from "@autopilot-agent/presentation";
import type { ChatRetrievalMode } from "@autopilot-agent/core";
import { conversationUrl, sessionApiUrl, settingsUrl } from "../conversation-target";
import type { WorkPreviewViewProps } from "../work-preview-state";
import { formatSize, getSessionImageUrl } from "../chat-page-helpers";
import type { Message, SourceItem } from "../chat-page-types";
import type { WebActivityState } from "@/lib/runtime-host/web-activity";
import type { WorkspaceSummary } from "../session-task-context";

interface ChatMessageItemProps {
  compacting?: boolean;
  forkEligible?:boolean;
  uiContinuation?: UiContinuation;
  msg: Message;
  showTurnPresentation?: boolean;
  workspaceId: string;
  workspace: WorkspaceSummary | undefined;
  sessionId: string;
  isChat: boolean;
  currentRetrieval: ChatRetrievalMode;
  presentation: AgentPresentationState;
  showProcess: boolean;
  renderEvidence: (sources?: SourceItem[]) => ReactNode;
  loading: boolean;
  canWrite: boolean;
  readOnlyReason: string | undefined;
  activity: WebActivityState | undefined;
  setRequestedJobId: Dispatch<SetStateAction<string | undefined>>;
  handleApproval: (messageId: string, approval: ApprovalItem, decision: "allow_once" | "allow_session" | "allow_workspace" | "deny") => Promise<void>;
  handleUserQuestion: (messageId: string, question: UserQuestionItem, answers: UserQuestionAnswerDraft[]) => Promise<void>;
  cancelCurrentTurn: () => Promise<void>;
  handleContinueTurn: (messageId: string) => Promise<void>;
  /** 停止请求在途：继续入口显示忙状态而不是静默失效（H2）。 */
  stopping: boolean;
  editingPrompt: { messageId: string; content: string } | null;
  setEditingPrompt: Dispatch<SetStateAction<{ messageId: string; content: string } | null>>;
  handleResendEditedPrompt: () => void;
  handleCopyMessage: (messageId: string, content: string, label: "Prompt" | "回复") => Promise<void>;
  copiedMessageId: string | null;
  handleEditPrompt: (messageId: string, content: string) => void;
  setSelectedImage: Dispatch<SetStateAction<{ url: string; alt: string } | null>>;
  /** Work 内置预览接线；未传（Chat）时沿用原链接弹窗行为。 */
  workPreview?: WorkPreviewViewProps;
}

/** 用户正文走共享Prompt气泡，助手正文保留现有无边框容器。 */
function MessageBody({ user, fromThread, fullWidth, children }: { user: boolean; fromThread: boolean; fullWidth: boolean; children: ReactNode }) {
  return user ? <PromptMessage fromThread={fromThread}>{children}</PromptMessage> : <div className={`group relative break-words ${fullWidth ? "py-3" : "px-4 py-3"} text-sm leading-relaxed text-ink`}>{children}</div>;
}

/** 渲染单条消息气泡；展示顺序、条件分支和回调接线与原页面保持一致。 */
function ChatMessageItem({ compacting, msg,forkEligible, showTurnPresentation = true, workspaceId, workspace, sessionId, isChat, currentRetrieval, presentation, showProcess, renderEvidence, loading, canWrite, readOnlyReason, activity, setRequestedJobId, handleApproval, handleUserQuestion, cancelCurrentTurn, handleContinueTurn, stopping, editingPrompt, setEditingPrompt, handleResendEditedPrompt, handleCopyMessage, copiedMessageId, handleEditPrompt, setSelectedImage, workPreview, uiContinuation }: ChatMessageItemProps) {
  // Work时间线内包含右对齐Prompt，父容器需共享完整消息列，避免二次限宽与内缩。
  const fileActions=useContext(WorkFileActions);
  const openWorkSession = useContext(WorkSessionActions);
  const fullWidth = msg.role === "assistant" && Boolean(msg.turnId || msg.frozenReply) && !isChat;
  const assistantAnswers = msg.role === "assistant" && msg.turnId ? selectAssistantAnswers(presentation, msg.turnId) : [];
  const terminalTurn = turnHasEnded();
  /** 仅当前消息的可信终态可展示 Edited，继续执行中或等待交互时隐藏。 */
  function turnHasEnded() {
    if (msg.role !== "assistant" || msg.activity || msg.stopState === "requesting" || msg.stopState === "pending") return false;
    return !!msg.turnId && presentation.items.some(function ended(item) {
      return item.kind === "turn_summary" && item.turnId === msg.turnId && ["completed", "failed", "interrupted", "limit_reached"].includes(item.state);
    }) && !presentation.items.some(function waiting(item) {
      return (item.kind === "approval" || item.kind === "user_question") && item.turnId === msg.turnId && item.state === "required";
    });
  }
  const assistantReplyContent = assistantAnswers[assistantAnswers.length - 1]?.content ?? (msg.role === "assistant" && (!isChat || !msg.turnId) ? msg.content : undefined);
  const turnSummary = presentation.items.find(function summary(item) { return item.kind === "turn_summary" && item.turnId === msg.turnId; });
  const replyFinished = msg.turnId
    ? turnSummary?.kind === "turn_summary" && (turnSummary.state === "completed" || turnSummary.state === "failed" || (turnSummary.state === "interrupted" && msg.termination?.recoverable === false)) && !msg.canContinue && msg.termination?.recoverable !== true && !msg.activity && msg.stopState !== "requesting" && msg.stopState !== "pending" && !presentation.items.some(function waiting(item) { return "turnId" in item && item.turnId === msg.turnId && (item.kind === "approval" || item.kind === "user_question") && item.state === "required"; })
    : !msg.activity && !msg.canContinue;
  if (msg.role === "assistant" && msg.turnId && !showTurnPresentation) return null;
  if (!isChat && msg.clientRecordId?.startsWith("manual-stop:")) return null;

  /** 首轮与消费点气泡共享原图预览和会话归属。 */
  function renderAttachments(attachments:{id:string;name:string}[]|undefined){
    return attachments?.map((attachment) => {
          const imageUrl = getSessionImageUrl(workspaceId, sessionId, attachment.id);
          return (
            <button
              key={attachment.id}
              type="button"
              onClick={() => imageUrl && setSelectedImage({ url: imageUrl, alt: attachment.name })}
              className="mb-2 flex w-full items-center gap-3 border border-ink bg-card px-3 py-2 text-left text-xs hover:bg-ink/10"
              title="点击查看已上传图片"
            >
              {imageUrl && <Image unoptimized={!isChat} src={imageUrl} alt="" width={48} height={48} className="h-12 w-12 shrink-0 border border-ink object-cover" />}
              <span className="min-w-0 flex-1 truncate">图片附件：{attachment.name}</span>
              <span className="shrink-0 text-muted">已上传 · 点击查看</span>
            </button>
          );
        });
  }
  return (
    <div
      data-work-prompt={!isChat && msg.role==="user"?msg.id:undefined} data-prompt-preview={!isChat && msg.role==="user"?msg.content:undefined}
      data-work-source={!isChat && msg.role==="assistant"?msg.turnId??msg.id:undefined}
      data-reading-anchor={!isChat?"message:"+(msg.role==="assistant" && msg.turnId?msg.turnId:msg.id):undefined}
      className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}
    >
      {/* Work时间线使用整列，普通Prompt仍在各自容器内限宽并右对齐。 */}
      <div className={fullWidth ? "w-full" : msg.role === "assistant" ? "w-fit min-w-[min(32rem,100%)] max-w-[80%]" : "max-w-[80%]"}>
        <MessageBody user={msg.role === "user"} fromThread={msg.origin?.kind === "thread"} fullWidth={fullWidth}>
        {msg.role === "assistant" && (
          <span className="inline-flex items-center justify-center w-5 h-5 text-ink-on-dark text-xs mr-2"></span>
        )}
        {msg.files?.map((file, index) => (
          <div key={`${file.name}-${file.size}-${index}`} className="flex items-center gap-2 mb-2 px-3 py-2 border border-ink bg-card text-xs">
            📎 {file.name}
            <span className="text-muted">{formatSize(file.size)}</span>
          </div>
        ))}
        {msg.knowledgeFiles?.map((file, index) => (
          <div key={`${file.name}-${file.size}-${index}`} className="flex items-center gap-2 mb-2 px-3 py-2 border border-ink bg-card text-xs">
            📎 {file.name}
            <span className="text-muted">{formatSize(file.size)}</span>
          </div>
        ))}
        {renderAttachments(msg.attachments)}
        {msg.diagnostics?.filter(function visible(diagnostic) { return isChat || diagnostic !== "LEGACY_MEMORY_REVIEW_REQUIRED"; }).map((diagnostic, index) => <div key={`${diagnostic}-${index}`} className="mt-2 border-l-4 border-accent bg-accent/10 px-3 py-2 text-xs">{diagnostic}</div>)}
        {msg.role === "assistant" && msg.turnId && (
          <TurnPresentation artifacts={msg.artifacts} renderAttachments={renderAttachments}
            uiContinuation={uiContinuation}
            workspaceId={workspaceId}
            questionsUrl={isChat ? undefined : sessionApiUrl(workspaceId, sessionId, "/questions") ?? undefined}
            state={presentation}
            turnId={msg.turnId}
            showThinking={showProcess}
            evidence={renderEvidence(msg.sources)}
            failure={msg.failure}
            termination={msg.termination}
            settingsHref={settingsUrl(workspaceId,sessionId)}
            readOnly={Boolean(readOnlyReason)}
            productMode={isChat ? "chat" : "work"}
            workPreview={workPreview}
            ragEvidence={isChat && currentRetrieval === "rag"}
            disabled={loading || !canWrite || stopping}
            isResuming={msg.activity === "answer"}
            manualStop={msg.manualStop || msg.stopState === "stopped"}
            activity={activity}
            onOpenBackgroundJob={function openBackgroundJob(jobId) { setRequestedJobId(jobId); }}
            onApprovalDecision={(approval, decision) => void handleApproval(msg.id, approval, decision)}
            onUserQuestionSubmit={(question, answers) => handleUserQuestion(msg.id, question, answers)}
            onUserQuestionCancel={function cancelUserQuestionTurn() { void cancelCurrentTurn(); }}
          />
        )}
        {msg.role === "assistant" && msg.activity === "answer" && !msg.turnId && <ActivityIndicator running />}
        {msg.role === "assistant" && msg.activity === "ingest" && !msg.turnId && <KnowledgeIngestProgress steps={msg.processSteps || []} />}
        {msg.role === "assistant" && msg.knowledgeIngestItems?.length && (
          <KnowledgeIngestCard readOnly={!isChat} items={msg.knowledgeIngestItems} workspaceName={workspace?.displayName || "当前"} />
        )}
        {msg.inherited && msg.frozenReply && <FrozenWorkProcess reply={msg.frozenReply} renderAttachments={renderAttachments}/>}
        {msg.inherited && !!msg.processSteps?.length && <details><summary>查看过程</summary>{msg.processSteps.map(function step(s,i){return <p key={i}>{s.message}</p>;})}</details>}
        {msg.content && msg.role === "assistant" && !msg.turnId && (
          <div data-work-answer={!isChat?msg.id:undefined}><MarkdownRenderer work={!isChat} content={msg.content} ragEvidence={isChat && currentRetrieval === "rag"} onOpenInPreview={workPreview?.onOpenInPreview} /></div>
        )}
        {!isChat && msg.role === "assistant" && msg.stopState && <p role="status" className="mt-3 text-xs text-muted">{msg.stopState === "requesting" ? "正在请求停止，等待执行宿主确认。" : msg.stopState === "pending" ? "停止待确认，可刷新状态或重试停止。" : "任务已停止。"}</p>}
        {/* 继续/停止的失败原因在当前消息内结构化展示，不依赖不可见的普通 content（H2）。 */}
        {!isChat && !readOnlyReason && msg.role === "assistant" && msg.recoveryError && (
          <p role="alert" className="mt-3 border-l-4 border-error bg-error/10 px-3 py-2 text-xs text-ink">{msg.recoveryError}</p>
        )}
        {!isChat && !readOnlyReason && msg.role === "assistant" && msg.canContinue && (
          <button
            type="button"
            onClick={() => void handleContinueTurn(msg.id)}
            disabled={loading || !canWrite || stopping}
            title={stopping ? "正在停止任务，请等待服务端确认后再继续" : undefined}
            className="mt-3 inline-flex items-center gap-2 border-2 border-accent bg-accent/10 px-3 py-1.5 text-xs font-semibold text-accent transition hover:bg-accent hover:text-ink-on-dark disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {stopping ? "正在停止…" : "继续执行"}
          </button>
        )}
        {msg.role === "assistant" && assistantReplyContent && replyFinished && (
          <div className={isChat ? "absolute left-4 top-full z-10 flex gap-1 pt-1 opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto" : "mt-2 flex gap-1"}>
            <button
              type="button"
              onClick={() => void handleCopyMessage(msg.id, assistantReplyContent, "回复")}
              className="flex h-6 w-6 items-center justify-center border-2 border-ink bg-card text-ink hover:bg-ink hover:text-ink-on-dark"
              aria-label={copiedMessageId === msg.id ? "已复制回复" : "复制回复"}
              title={copiedMessageId === msg.id ? "已复制回复" : "复制回复"}
            >
              {!isChat && copiedMessageId===msg.id ? <span aria-hidden="true">✓</span> : <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><rect x="5.25" y="1.75" width="8.5" height="10.5" /><path d="M10.75 12.25v2H2.25v-10.5h3" /></svg>}
            </button>
            {!isChat && canWrite && !readOnlyReason && (msg.forkTurnId || (forkEligible && msg.turnId)) && <ForkReply key={sessionId+msg.id} workspaceId={workspaceId} sessionId={sessionId} turnId={(msg.forkTurnId??msg.turnId)!}/>}
          </div>
        )}
        {msg.content && msg.role === "user" && (
          editingPrompt?.messageId === msg.id ? (
            <div className="space-y-2">
              <textarea
                rows={3}
                value={editingPrompt.content}
                onChange={function updateEditingPrompt(event) {
                  setEditingPrompt((current) => current?.messageId === msg.id ? { ...current, content: event.target.value } : current);
                }}
                onKeyDown={function submitEditingPrompt(event) {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode!==229) {
                    event.preventDefault();
                    handleResendEditedPrompt();
                  }
                }}
                className="w-full resize-y border-2 border-ink bg-card px-2 py-2 text-sm outline-none focus:border-accent"
                aria-label="编辑历史 Prompt"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleResendEditedPrompt}
                  disabled={(!editingPrompt.content.trim() && (isChat || !replyQuoteDisplay(msg.content).quotes.length)) || loading}
                  className="border-2 border-accent bg-accent px-2 py-1 text-[10px] font-semibold text-ink-on-dark hover:bg-ink disabled:cursor-not-allowed disabled:opacity-50"
                >
                  发送此版本
                </button>
                <button
                  type="button"
                  onClick={function cancelEditingPrompt() { setEditingPrompt(null); }}
                  className="border-2 border-ink px-2 py-1 text-[10px] hover:bg-ink hover:text-ink-on-dark"
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <>
              {isChat?<span className="whitespace-pre-wrap">{msg.content}</span>:<WorkPrompt files={msg.fileMentions} content={msg.content} skills={msg.selectedSkills}/>}
              {msg.origin?.kind === "thread" && msg.handoffDisplay && (
                <details className="mt-3 border-t border-ink/20 pt-2">
                  <summary className="cursor-pointer text-xs font-semibold">交接摘要</summary>
                  <p className="mt-2 whitespace-pre-wrap">{msg.handoffDisplay.summary}</p>
                </details>
              )}
              <div className="absolute right-0 top-full z-10 hidden pt-1 group-hover:block group-focus-within:block">
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => void handleCopyMessage(msg.id, msg.content, "Prompt")}
                    className="flex h-6 w-6 items-center justify-center border-2 border-ink bg-card text-ink hover:bg-ink hover:text-ink-on-dark"
                    aria-label={copiedMessageId === msg.id ? "已复制 Prompt" : "复制 Prompt"}
                    title={copiedMessageId === msg.id ? "已复制 Prompt" : "复制 Prompt"}
                  >
                    <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><rect x="5.25" y="1.75" width="8.5" height="10.5" /><path d="M10.75 12.25v2H2.25v-10.5h3" /></svg>
                  </button>
                  <button
                    type="button"
                    hidden={msg.inherited || !isChat && (!msg.editableAfterStop || !canWrite || loading || stopping)}
                    onClick={() => handleEditPrompt(msg.id, msg.content)}
                    className="flex h-6 w-6 items-center justify-center border-2 border-ink bg-card text-ink hover:bg-ink hover:text-ink-on-dark"
                    aria-label="编辑后重发"
                    title="编辑后重发"
                  >
                    <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><path d="m3 11.75-.75 2.5 2.5-.75 8.5-8.5-1.75-1.75Z" /><path d="m10.75 3.5 1.75 1.75" /></svg>
                  </button>
                </div>
              </div>
            </>
          )
        )}
      {!isChat && ((terminalTurn && msg.turnId && (msg.artifacts?.length || (turnSummary?.kind==="turn_summary" && turnSummary.modifiedFileCount) ||
        presentation.items.some(function mutationHint(item) { return item.kind === "tool_call" && item.turnId === msg.turnId && item.state === "completed" && (item.toolName === "write_file" || item.toolName === "edit_file"); }))) || msg.frozenEdits?.length || msg.inheritedDiffs?.length) ? <WorkEditedCard
        key={JSON.stringify([workspaceId, sessionId, msg.turnId ?? msg.id])}
        url={msg.turnId ? sessionApiUrl(workspaceId, sessionId, "/changes?" + new URLSearchParams({ turn: msg.turnId, edited: "1" })) ?? undefined : undefined}
        revision={msg.turnId ? turnSummary?.id + ":" + (turnSummary?.kind === "turn_summary" ? turnSummary.durationMs : "") : undefined}
        knownPaths={msg.artifacts} frozenEdits={msg.frozenEdits} inherited={msg.inheritedDiffs}
        onUndo={canWrite && !readOnlyReason && msg.turnId && fileActions?.undo ? function undo() { fileActions.undo!(msg.turnId!); } : undefined}
        onChanges={msg.turnId && fileActions ? function changes() { fileActions.changes(msg.turnId!); } : undefined}
      /> : null}
      {!isChat && !msg.inherited && msg.role === "assistant" && turnSummary?.kind === "turn_summary" && !msg.activity && msg.stopState !== "requesting" && msg.stopState !== "pending" && openWorkSession && !!msg.createdThreads?.length && (
        <ul aria-label="本轮新建的协作会话" className="mt-3 divide-y divide-ink/20 border-2 border-ink bg-card">
          {msg.createdThreads.map(function child(thread) {
            return <li key={thread.id}>
              <button type="button" className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-accent/10 focus-visible:bg-accent/10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent" onClick={function open() { openWorkSession!(conversationUrl(workspaceId, thread.id)); }}>
                <svg aria-hidden="true" className="h-4 w-4 shrink-0 text-muted" viewBox="0 0 16 16" fill="none" stroke="currentColor"><path d="M7.8 2a5.7 5.7 0 0 0-5 8.4L2 14l3.6-1a5.7 5.7 0 1 0 2.2-11Z" /></svg>
                <span className="min-w-0"><strong className="block truncate">{thread.title}</strong><span className="block truncate text-xs text-muted">{thread.summary}</span></span>
              </button>
            </li>;
          })}
        </ul>
      )}
      </MessageBody>
      {!isChat && msg.role === "assistant" && msg.turnId && <>{presentation.items.filter(function compact(item) {
        return item.kind === "context_notice" && item.turnId === msg.turnId && item.trigger === "manual";
      }).map(function divider(item) {
        return item.kind === "context_notice" && <WorkTimelineDivider key={item.id} className="mt-3">上下文已压缩{item.tokens && ` · ${item.tokens.before.toLocaleString()} → ${item.tokens.after.toLocaleString()} tokens`}</WorkTimelineDivider>;
      })}{compacting && <WorkTimelineDivider className="mt-3" pending>正在压缩上下文</WorkTimelineDivider>}</>}
      </div>
    </div>
  );
}

/** 流式更新只重绘当前 Turn；历史消息的 Markdown 和工具卡保持已提交结果。 */
function areChatMessageItemPropsEqual(previous: ChatMessageItemProps, next: ChatMessageItemProps): boolean {
  if(previous.compacting!==next.compacting)return false;
  const previousIsCurrentTurn = Boolean(previous.msg.turnId && previous.presentation.turnId === previous.msg.turnId);
  const nextIsCurrentTurn = Boolean(next.msg.turnId && next.presentation.turnId === next.msg.turnId);
  const presentationUnchanged = previous.presentation === next.presentation || (!previousIsCurrentTurn && !nextIsCurrentTurn);
  const activityUnchanged = previous.activity === next.activity || (!previous.msg.turnId && !next.msg.turnId);
  return previous.msg === next.msg
    && previous.forkEligible === next.forkEligible
    && previous.workspaceId === next.workspaceId
    && previous.workspace === next.workspace
    && previous.sessionId === next.sessionId
    && previous.isChat === next.isChat
    && previous.currentRetrieval === next.currentRetrieval
    && previous.showProcess === next.showProcess
    && previous.renderEvidence === next.renderEvidence
    && previous.loading === next.loading
    && previous.canWrite === next.canWrite
    && previous.stopping === next.stopping
    && previous.readOnlyReason === next.readOnlyReason
    && presentationUnchanged
    && activityUnchanged
  && previous.editingPrompt === next.editingPrompt
  && previous.copiedMessageId === next.copiedMessageId
  && previous.workPreview === next.workPreview
  && previous.uiContinuation === next.uiContinuation;
}

export default memo(ChatMessageItem, areChatMessageItemPropsEqual);
