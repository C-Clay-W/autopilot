/** chat-page-content.tsx — 单 Session 装配层：组合四组现有 Hook 与叶子 UI 组件，只保留必要装配与跨区域派生值，不新增业务判断。 */
"use client";

import { useCallback, useMemo, useState, useRef, useEffect, type ReactNode } from "react";
import PermissionPanel from "./components/PermissionPanel";
import ThreadCollaborationPanel from "./components/ThreadCollaborationPanel";
import StorageQuotaPanel from "./components/StorageQuotaPanel";
import { ArrowLeft, FolderTree, GitCompare, PanelRight } from "lucide-react";
import ChatPageHeader from "./components/ChatPageHeader";
import { selectTurnTodoSnapshot } from "@autopilot-agent/presentation";
import { useWorkUndo } from "./hooks/useWorkUndo";
import Popconfirm from "./components/Popconfirm";
import ChatMessageList from "./components/ChatMessageList";
import {replyQuoteDisplay} from "@/lib/work-prompt";
import WorkChatSurface from "./components/WorkChatSurface";
import WorkContextControl from "./components/WorkContextControl";
import ChatComposer from "./components/ChatComposer";
import ChildTaskStrip from "./components/ChildTaskStrip";
import ChatImagePreview from "./components/ChatImagePreview";
import {WorkFileActions,type FileMention} from "./components/work-file-actions";
import { WorkSessionActions } from "./components/work-session-actions";
import { selectConversation, verifyWorkSessionLink } from "./chat-navigation";
import type {WorkFileLocation} from "../../../desktop/src/renderer/browser/WorkFiles";
import WorkFilePanel from "./components/WorkFilePanel";
import DiffSidebar from "./components/DiffSidebar";
import DiffSidebarDivider from "./components/DiffSidebarDivider";
import WorkPreviewPanel from "./components/WorkPreviewPanel";
import WorkPreviewLayout from "./components/WorkPreviewLayout";
import {
  admitAutoOpenPreview,
  closedPreview,
  createPreviewAutoOpenSuppression,
  createPreviewRatioMemory,
  createRequestGeneration,
  evaluateAfterTurnCandidate,
  canAutoOpenPreview,
  findPreviewCandidateTurnId,
  invalidatePendingAutoCandidates,
  isDualPaneCapable,
  listPreviewCandidates,
  listStartedPreviewCalls,
  previewEmbeddingUnknown,
  previewFailed,
  previewLoaded,
  previewTargetReady,
  startPreviewResolve,
  suppressAutoOpenTurn,
  type PreviewCandidate,
  type PreviewStartedCall,
  type WorkPreviewPanelState,
  type WorkPreviewViewProps,
} from "./work-preview-state";

import { useNotice } from "./components/Notice";
import { useSmartScroll } from "./hooks/useSmartScroll";
import { useSidebar } from "./sidebar-context";
import type { ApprovalItem, UserQuestionItem } from "@autopilot-agent/presentation";
import { CHAT_SCOPE, sessionApiUrl } from "./conversation-target";
import type { ChatRetrievalMode, ContextUsageView } from "@autopilot-agent/core";
import type { WorkspaceSummary } from "./session-task-context";
import { useSessionTaskContext, useSessionTaskList } from "./session-task-context";
import { useThreadTasks } from "./hooks/useThreadTasks";
import { useThreadGroups } from "./hooks/useThreadGroups";
import { createWorkspaceSessionKey } from "./session-task-store";
import { isDisplayableSource } from "./chat-page-helpers";
import type { ComposerInputActions, SourceItem } from "./chat-page-types";
import { useSessionConversation } from "./hooks/useSessionConversation";
import { useWorkControls } from "./hooks/useWorkControls";
import { useTurnRecoveryActions } from "./hooks/useTurnRecoveryActions";
import { useConversationSubmission } from "./hooks/useConversationSubmission";

/** 共用传输地址解析；Chat 作用域永远不发送到 Work API。 */
const getWorkspaceSessionUrl = sessionApiUrl;

/** Diff 侧边栏宽度常量：参考 DS columns.ts 的右栏/中栏下限，按现有页面取值。 */
const DIFF_SIDEBAR_MIN = 300;
/** 聊天主栏在 Diff 打开时受保护的最小宽度。 */
const CHAT_MIN_WIDTH = 400;

/** 同一个会话视图按产品切换能力，已经挂载的后台实例保持原有身份。 */
export default function ChatPageContent({ workspaceId, workspace, sessionId, active = false, retrievalMode = "none", onSessionCreated, onSessionStarting, onOpenWorkspacePicker, onRetrievalChange }: { workspaceId: string; workspace?: WorkspaceSummary; sessionId: string; active?: boolean; retrievalMode?: ChatRetrievalMode; onSessionCreated(sessionId: string): void; onSessionStarting(): void; onOpenWorkspacePicker(): void; onRetrievalChange(mode: ChatRetrievalMode): void }) {
  const { toggleSidebar, toggleDesktopSidebar, desktopSidebarOpen, sidebarOpen, closeSidebar } = useSidebar();
  const isChat = workspaceId === CHAT_SCOPE;
  const hasWorkspace = isChat || Boolean(workspaceId && workspace?.available && workspace.trustStatus === "trusted");
  const [permissionPanelOpen, setPermissionPanelOpen] = useState(false);
  const [threadsPanelOpen, setThreadsPanelOpen] = useState(false);
  const [storageQuotaPanelOpen, setStorageQuotaPanelOpen] = useState(false);
  // 专用协作入口保留给未来Subagent；普通会话与侧栏观察继续独立工作。
  const showThreadCollaborationUi = false;
  const [rightView,setRightView]=useState<"closed"|"start"|"changes"|"files">("closed");
  const [fileLocation,setFileLocation]=useState<WorkFileLocation>();
  const [fileMentions,setFileMentions]=useState<FileMention[]>([]);
  const [diffTarget,setDiffTarget]=useState<{turn:string}>();
  function openWorkFile(location:WorkFileLocation){closePreviewPanel();setFileLocation({...location});setRightView("files");}
  const diffSidebarOpen=rightView==="changes";
  const rightOpen=rightView!=="closed";
  const rightTrigger=useRef<HTMLButtonElement|null>(null);
  /** Diff 侧边栏桌面端宽度：由本布局持有，分隔条拖动/键盘调整；窄屏 overlay 不消费。 */
  const [resizedRightWidth, setResizedRightWidth] = useState<number>();
  /** Diff 行容器宽度：用 ResizeObserver 测量实际 flex 行，限值按容器而非 window 计算。 */
  const diffRowRef = useRef<HTMLDivElement>(null);
  const [diffRowWidth, setDiffRowWidth] = useState(0);
  useEffect(function trackDiffRowWidth() {
    const el = diffRowRef.current;
    if (!el) return;
    const observer = new ResizeObserver(function measureRow(entries) {
      const width=entries[0]?.contentRect.width;
      if(width)setDiffRowWidth(width);
    });
    observer.observe(el);
    return function unobserveRow() {
      observer.disconnect();
    };
  }, []);
  // 宽屏平分聊天区与右栏，用户拖动后使用其选定宽度。两栏放不下时使用覆盖层。
  const splitWidth = Math.max(0, diffRowWidth - 8);
  const rightOverlay = diffRowWidth > 0 && splitWidth < DIFF_SIDEBAR_MIN + CHAT_MIN_WIDTH;
  const diffSidebarMax = Math.max(DIFF_SIDEBAR_MIN, splitWidth - CHAT_MIN_WIDTH);
  const diffSidebarWidth = Math.min(diffSidebarMax, Math.max(DIFF_SIDEBAR_MIN, resizedRightWidth ?? Math.floor(splitWidth / 2)));
  /** Work 内置预览面板状态：绑定打开时所在 sessionId；会话切换关闭，返回不补打开。 */
  const [preview, setPreview] = useState<{ sessionId: string; state: WorkPreviewPanelState }>(function initialPreviewState() { return { sessionId: "", state: closedPreview() }; });
  const previewRef = useRef(preview);
  useEffect(function syncPreviewRef() { previewRef.current = preview; });
  /** 左栏会话内存比例（0–100）：宽度按当前容器派生，容器变化比例不变。 */
  const [previewLeftRatio, setPreviewLeftRatio] = useState(50);
  const previewRatioMemoryRef = useRef(createPreviewRatioMemory());
  const previewGenerationRef = useRef(createRequestGeneration());
  const previewToolbarRef = useRef<HTMLDivElement | null>(null);
  /** now/after_turn 自动打开的一次性消费记录（判定 4）。 */
  const autoOpenedPreviewRef = useRef<Set<string>>(new Set());
  /** 用户动作抑制：手动选择淘汰的更早候选、关闭后的整轮抑制（判定 6/AC-7）。 */
  const previewSuppressionRef = useRef(createPreviewAutoOpenSuppression());
  /** 最近一次渲染的工具交付候选快照：用户动作以此刻已存在的候选为边界。 */
  const previewCandidatesRef = useRef<PreviewCandidate[]>([]);
  /** 此刻已开始的 open_preview 调用快照：动作前已开始、动作后才完成的调用不得覆盖用户选择。 */
  const previewStartedCallsRef = useRef<PreviewStartedCall[]>([]);
  /** 当前工具交付导航的 previewId；resolving 阶段面板尚无目标，关闭时用它反查 Turn。 */
  const panelPreviewIdRef = useRef<string | null>(null);
  /** 待执行的自动展开定时器；实例失活或卸载时必须清除（AC-5）。 */
  const previewTimersRef = useRef<Set<number>>(new Set());
  const [resolvingPreviewId, setResolvingPreviewId] = useState<string | null>(null);
  /** 当前实例是否可见活动：异步响应落地前重核，隐藏实例不得改写面板或挂载 iframe（AC-5）。 */
  const previewActiveRef = useRef(active);
  useEffect(function syncPreviewActiveRef() { previewActiveRef.current = active; }, [active]);
  /** 清除全部待执行的自动展开定时器（幂等）。 */
  const clearPreviewTimers = useCallback(function clearPreviewTimers() {
    for (const timerId of previewTimersRef.current) window.clearTimeout(timerId);
    previewTimersRef.current.clear();
  }, []);
  /**
   * 用户显式预览动作（手动打开、结果内切换、关闭面板）：清除待执行自动展开，
   * 淘汰此刻已存在的自动候选；关闭时另把抑制提升到 Turn 身份（AC-7/判定 6）。
   */
  const markUserPreviewAction = useCallback(function markUserPreviewAction(options: { suppressTurn: boolean }) {
    clearPreviewTimers();
    const candidates = previewCandidatesRef.current;
    invalidatePendingAutoCandidates(previewSuppressionRef.current, candidates, previewStartedCallsRef.current);
    if (!options.suppressTurn) return;
    const target = previewRef.current.state.target;
    const previewId = target?.source === "tool_delivery" ? target.previewId : panelPreviewIdRef.current ?? undefined;
    const turnId = target?.turnId ?? findPreviewCandidateTurnId(candidates, previewId);
    if (turnId) suppressAutoOpenTurn(previewSuppressionRef.current, turnId);
  }, [clearPreviewTimers]);
  const previewOpen = !isChat && hasWorkspace && active && preview.sessionId === sessionId && preview.state.phase !== "closed";
  const previewDual = previewOpen && isDualPaneCapable(diffRowWidth);
  /** 本挂载实例内经历 Live 流的轮次集合；历史回放轮不在其中（判定 2/G6）。 */
  const liveTurnIdsRef = useRef<Set<string>>(new Set());
  const [contextRequest,setContextRequest]=useState(0);
  const [compactConfirmOpen, setCompactConfirmOpen] = useState(false);
  const [compacting, setCompacting] = useState<{ sessionId: string; turnId?: string }>();
  const compactRequest = useRef(false);
  const [editingPrompt, setEditingPrompt] = useState<{ messageId: string; content: string } | null>(null);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [selectedImage, setSelectedImage] = useState<{ url: string; alt: string } | null>(null);
  const [requestedJobId, setRequestedJobId] = useState<string | undefined>();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerInputRef = useRef("");
  const composerInputActionsRef = useRef<ComposerInputActions | null>(null);
  const canWriteRef = useRef(false);
  const workspaceSessionKey = createWorkspaceSessionKey(workspaceId || "unselected", sessionId || "draft");
  const { containerRef, contentRef, isPinned, unreadCount, handleScroll, showLatest, jumpToReading, notifyNewProgress } = useSmartScroll({ sessionId: workspaceSessionKey,active:isChat?undefined:active });
  const notice = useNotice();
  const sessionLinkRequest = useRef<AbortController | undefined>(undefined);
  useEffect(function releaseLinkOnLeave() {
    return function release() { sessionLinkRequest.current?.abort(); };
  }, [active, workspaceId, sessionId]);

  /** 只允许当前页面最后一次受信跳转生效；失败不离开正在读的会话。 */
  const openWorkSession = useCallback(async function openWorkSession(href: string) {
    if (!active) return;
    sessionLinkRequest.current?.abort();
    const request = new AbortController();
    sessionLinkRequest.current = request;
    const source = window.location.href;
    const target = await verifyWorkSessionLink(href, window.location.origin, request.signal).catch(function unavailable() { return null; });
    if (request.signal.aborted || window.location.href !== source) return;
    if (target) selectConversation(target.workspaceId, target.sessionId);
    else notice.error("目标 Work 会话不可用，请检查项目及会话是否仍存在");
  }, [active, notice]);

  const {
    showSources,
    showProcess,
    databaseEnabled,
    databaseSyncing,
    databaseSyncMessage,
    databaseSyncElapsedSeconds,
    storageQuota,
    updateStorageQuota,
    skillCatalog,
    selectedSkills, setSelectedSkills,
    pinnedSkills, setPinnedSkills,
    getSkillDisplayName,
    togglePinnedSkill,
    syncDatabase,
  } = useWorkControls({ isChat, workspaceId, canWriteRef, hasWorkspace });

  const {
    messages, setMessages,
    presentation, setPresentation,
    activity, setActivity,
    loading, setLoading,
    streamingMessageId, setStreamingMessageId,
    activeTurnId, setActiveTurnId, chatObservation,
    sessionMeta, setSessionMeta,
    readOnlyReason, setReadOnlyReason,
    historyReady, setHistoryReady,
    historyError,
    chatAttachments, setChatAttachments,
    pendingInputs, setPendingInputs,
    inputDeliveryNotice, setInputDeliveryNotice,
    resumePendingSessionId, setResumePendingSessionId,
    contextUsage, setContextUsage,
    currentSessionIdRef,
    currentWorkspaceIdRef,
    requestAbortRef, chatStartPendingRef,
    locallyCreatedSessionRef,
    pendingInputsRef,
    joinedInputIdsRef,
    historyInputIdsRef,
    activeTurnRef,
    cancelRequestedRef,
    cancelledTurnIdsRef,
    cancelInFlightRef,
    transportDisconnectedRef,
    awaitingApprovalRef,
    awaitingUserInputRef,
    executionEpochRef,
    executionFactRef,
    queuedFollowUpTurnIdRef,
    getSessionController,
    setTransportState,
    markAwaitingUserInput,
    clearActiveTurn,
    loadHistory, readTurnCursor,
    consumeAgentStream,
  } = useSessionConversation({ workspaceId, sessionId, isChat, active, notifyNewProgress, setSelectedSkills, setPinnedSkills });

  const { threadGroupRevision, threadDirectoryRevisions } = useSessionTaskContext();
  const sessionItems = useSessionTaskList();
  // 仅可见的 Work 会话读取协作归属；隐藏的已访问页面不重复发请求（P19 A/B 轮已由 Sidebar 按工作区读取）。
  const { groups } = useThreadGroups({ workspaceId, enabled: showThreadCollaborationUi && !isChat && active && Boolean(workspaceId), refreshKey: `${threadGroupRevision}:${threadDirectoryRevisions?.[workspaceId] ?? 0}` });
  const { items: childTasks, error: threadTasksError } = useThreadTasks({ workspaceId, sessionId, groups, active: !isChat && active && Boolean(workspaceId), refreshKey: `${threadGroupRevision}:${sessionItems.map(function status(item) { return `${item.session.id}:${item.phase}`; }).join("|")}` });

  const canWrite = hasWorkspace && historyReady && !readOnlyReason;
  canWriteRef.current = canWrite;
  const currentRetrieval = sessionMeta?.chatRetrievalMode ?? retrievalMode;

  const {
    stopping,
    cancelCurrentTurn,
    handleContinueTurn,
    handleApproval,
    handleUserQuestion,
    cancelPendingInput,
    refreshTransport,
    requestFollowQueuedTurn,observeHostStartedTurn,
  } = useTurnRecoveryActions({
    isChat,
    workspaceId,
    sessionId,
    canWrite,
    messages,
    loading,
    activeTurnId,
    chatObservation,
    streamingMessageId,
    resumePendingSessionId,
    textareaRef,
    setMessages,
    setLoading,
    setActivity,
    setPresentation,
    setStreamingMessageId,
    setActiveTurnId,
    setPendingInputs,
    setResumePendingSessionId,
    loadHistory,
    readTurnCursor,
    consumeAgentStream,
    getSessionController,
    setTransportState,
    clearActiveTurn,
    markAwaitingUserInput,
    activeTurnRef,
    cancelRequestedRef,
    cancelledTurnIdsRef,
    cancelInFlightRef,
    requestAbortRef,
    chatStartPendingRef,
    transportDisconnectedRef,
    awaitingApprovalRef,
    awaitingUserInputRef,
    executionEpochRef,
    executionFactRef,
    pendingInputsRef,
    currentSessionIdRef,
    currentWorkspaceIdRef,
  });

  const workUndo = useWorkUndo(!isChat && sessionId && active ? getWorkspaceSessionUrl(workspaceId, sessionId, "/undo") ?? undefined : undefined,
    canWrite && !loading && !stopping && !compacting, function refresh() { return loadHistory(sessionId, undefined, true); });

  /** 权限撤销从当前会话的公开授权精确匹配，异步期间切走即放弃后续写入。 */
  async function revokeGrant(constraint:string){
    const url=getWorkspaceSessionUrl(workspaceId,sessionId,"/permissions")!;
    const source=window.location.href;
    try{
      const response=await fetch(url,{cache:"no-store"});
      if(!response.ok)throw new Error();
      const {grants}=await response.json() as {grants:{constraint:string;toolName:string}[]};
      if(window.location.href!==source)return;
      const matches=grants.filter(function exact(g){return g.constraint===constraint;});
      if(matches.length!==1){notice.warning("请从授权管理中选择唯一匹配的授权。");setPermissionPanelOpen(true);return;}
      const result=await fetch(url,{method:"DELETE",headers:{"Content-Type":"application/json"},body:JSON.stringify({toolName:matches[0].toolName,constraint})});
      if(!result.ok)throw new Error();
      if(window.location.href===source)notice.success("授权已撤销。");
    }catch{if(window.location.href===source)notice.error("无法撤销该授权。");}
  }
  /** 在工作区和会话绑定的 Job 路由执行明确指定的停止动作。 */
  async function stopNamedJob(jobId:string){
    const source=window.location.href;
    try{
      const url=getWorkspaceSessionUrl(workspaceId,sessionId,"/jobs/"+encodeURIComponent(jobId)+"/stop")!;
      const response=await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
      if(!response.ok)throw new Error();
      if(window.location.href===source)setRequestedJobId(jobId);
    }catch{if(window.location.href===source)notice.error("无法停止指定的后台任务。");}
  }
  /** 已解析意图只分派给当前 Work 已有的设置、交互、导航和运行操作。 */
  function runWorkCommand(a:import("../../../cli/src/types").CliAction|{type:"sessions"|"history"}){
    if(!active || isChat)return;
    if(a.type==="sessions"){
      if(window.matchMedia("(min-width: 768px)").matches){if(!desktopSidebarOpen)toggleDesktopSidebar();}
      else if(!sidebarOpen)toggleSidebar();
      return;
    }
    if(a.type==="history"){
      for(const fold of contentRef.current?.querySelectorAll<HTMLButtonElement>('button[data-work-history-fold][aria-expanded="false"]')??[])fold.click();
      jumpToReading();return;
    }
    if(a.type==="exit"){selectConversation(workspaceId,"");return;}
    if(a.type==="show_context"){setContextRequest(function request(n){return n+1;});return;}
    if(a.type==="compact"){void compactContext();return;}
    if(!canWrite){notice.warning("当前会话仅可查看。");return;}
    switch(a.type){
      case "set_model":case "open_model_picker":case "set_effort":case "open_effort_picker":
      case "set_permission_mode":case "open_permissions":case "list_skills":case "select_skill":
        composerInputActionsRef.current?.workSetting?.(a);return;
    }
    if(!sessionId){notice.warning("当前没有可操作的会话。");return;}
    switch(a.type){
      case "list_permission_grants":setPermissionPanelOpen(true);return;
      case "revoke_permission_grant":void revokeGrant(a.constraint);return;
      case "undo_preview":case "undo_confirm":
        if(loading || stopping || compacting || activeTurnId || awaitingApprovalRef.current || awaitingUserInputRef.current)notice.warning("请等待当前操作完成后再撤销。");
        else if(a.type==="undo_preview")void workUndo.open();else void workUndo.confirm();
        return;
      case "list_jobs":setRequestedJobId("");return;
      case "show_job":case "read_job_output":case "stop_job":
        if(!/^[\w-]+$/.test(a.jobId)){notice.warning("后台任务 ID 无效。");return;}
        if(a.type==="stop_job")void stopNamedJob(a.jobId);else setRequestedJobId(a.jobId);
        return;
      case "approve":{
        const owner=messages.findLast(function match(m){return m.role==="assistant" && m.turnId===pendingApproval?.turnId;});
        if(pendingApproval && owner && (pendingApproval.display?.allowedDecisions??["deny"]).includes(a.decision))void handleApproval(owner.id,pendingApproval,a.decision);
        else notice.warning("当前没有匹配的待审批决定。");
        return;
      }
      case "resume":
        if(pendingApproval || pendingUserQuestion)notice.warning("请先处理当前审批或问题。");
        else if(resumableMessageId)void handleContinueTurn(resumableMessageId);
        else notice.warning("当前会话没有可恢复的任务。");
        return;
      case "cancel_turn":
        if(activeTurnId || pendingApproval || pendingUserQuestion)void cancelCurrentTurn();else notice.warning("当前没有运行中的回合。");
        return;
    }
  }

  const {
    selectedFiles, setSelectedFiles,
    knowledgeProgress,
    submissionActivity,
    inputDelivery, setInputDelivery, quotes,setQuotes,
    handleSend,
    uiContinuation,
    handleFileSelect,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  } = useConversationSubmission({
    fileMentions,setFileMentions,openWorkFile,runWorkCommand,
    isChat,
    active,
    workspaceId,
    sessionId,
    hasWorkspace,
    canWrite:canWrite && compacting?.sessionId!==sessionId,
    currentRetrieval,
    loading,
    activeTurnId,
    messages,
    presentation,
    setPresentation,
    currentSessionIdRef,
    currentWorkspaceIdRef,
    cancelledTurnIdsRef,
    databaseEnabled,
    selectedSkills,
    setSelectedSkills,
    setPinnedSkills,
    textareaRef,
    inputRef: composerInputRef,
    inputActionsRef: composerInputActionsRef,
    onOpenWorkspacePicker,
    onSessionStarting,
    onSessionCreated,
    handleContinueTurn,
    cancelCurrentTurn,
    requestFollowQueuedTurn,
    setMessages,
    setLoading,
    setSessionMeta,
    setHistoryReady,
    setReadOnlyReason,
    setChatAttachments,
    setPendingInputs,
    setInputDeliveryNotice,
    setStreamingMessageId,
    setActiveTurnId,
    setActivity,
    setTransportState,
    clearActiveTurn,
    loadHistory,
    consumeAgentStream,
    getSessionController,
    requestAbortRef,
    chatStartPendingRef,
    cancelRequestedRef,
    cancelInFlightRef,
    locallyCreatedSessionRef,
    joinedInputIdsRef,
    historyInputIdsRef,
    activeTurnRef,
    pendingInputsRef,
    queuedFollowUpTurnIdRef,
    awaitingApprovalRef,
    awaitingUserInputRef,
    executionEpochRef,
    transportDisconnectedRef,
  });

  /** 空输入时的 Continue 入口复用既有恢复动作；只按结构化可恢复事实选择最近一条 Turn（H2）。 */
  const resumableMessage = [...messages].reverse().find((message) => message.role === "assistant" && message.canContinue && Boolean(message.turnId));
  const resumableMessageId = resumableMessage?.id;

  /** 按当前视口切换移动端抽屉或桌面端侧边栏。 */
  function handleSidebarToggle(): void {
    if (window.matchMedia("(min-width: 768px)").matches) {
      toggleDesktopSidebar();
      return;
    }
    toggleSidebar();
  }

  /** 关闭 Diff 侧边栏（Esc 与关闭按钮共用），并把焦点还给头部入口按钮（对齐 Context 面板焦点规范）。 */
  function closeDiffSidebar(): void {
    setRightView("closed");
    rightTrigger.current?.focus();
  }

  /** 关闭预览面板：取消在途请求，淘汰更早候选并把关闭抑制提升到 Turn（判定 6），保留会话比例。 */
  const closePreviewPanel = useCallback(function closePreviewPanel() {
    previewGenerationRef.current.next();
    // 已关闭时只是幂等收尾，不把无关的用户动作记成对预览的关闭抑制。
    if (previewRef.current.state.phase !== "closed") markUserPreviewAction({ suppressTurn: true });
    setPreview(function close(current) { return { sessionId: current.sessionId, state: closedPreview() }; });
    setResolvingPreviewId(null);
    panelPreviewIdRef.current = null;
  }, [markUserPreviewAction]);

  /** 解析工具交付引用并打开面板；结果内按钮与 now 交付共用，不抢焦点。 */
  const openPreviewDelivery = useCallback(async function openPreviewDelivery(targetPreviewId: string) {
    const endpoint = getWorkspaceSessionUrl(workspaceId, sessionId, "/previews/" + encodeURIComponent(targetPreviewId));
    if (isChat || !hasWorkspace || !endpoint) return;
    const generation = previewGenerationRef.current.next();
    panelPreviewIdRef.current = targetPreviewId;
    setRightView("closed");
    setResolvingPreviewId(targetPreviewId);
    setPreview({ sessionId, state: startPreviewResolve(null) });
    setPreviewLeftRatio(previewRatioMemoryRef.current.get(sessionId) ?? 50);
    try {
      const response = await fetch(endpoint);
      const payload = await response.json().catch(function emptyBody() { return {}; }) as { code?: string; error?: string; previewId?: string; turnId?: string; hostLabel?: string; navigationUrl?: string; sandboxProfile?: string; serviceState?: string; canStop?: boolean };
      if (!previewGenerationRef.current.isCurrent(generation) || !previewActiveRef.current) return;
      if (!response.ok || !payload.navigationUrl || !payload.hostLabel) {
        setPreview(function fail(current) { return { sessionId: current.sessionId, state: previewFailed(current.state, payload.error || "预览引用不存在或不属于当前会话") }; });
        return;
      }
      setPreview({ sessionId, state: previewTargetReady({
        source: "tool_delivery",
        previewId: payload.previewId ?? targetPreviewId,
        turnId: payload.turnId,
        hostLabel: payload.hostLabel,
        navigationUrl: payload.navigationUrl,
        sandboxProfile: payload.sandboxProfile === "strict_public" ? "strict_public" : "trusted_local",
        serviceState: payload.serviceState === "ready" || payload.serviceState === "redirect_pending" || payload.serviceState === "unavailable" ? payload.serviceState : "unchecked",
        canStop: payload.canStop === true,
      }) });
    } catch {
      if (previewGenerationRef.current.isCurrent(generation) && previewActiveRef.current) {
        setPreview(function fail(current) { return { sessionId: current.sessionId, state: previewFailed(current.state, "预览面板连接失败，请稍后重试") }; });
      }
    } finally {
      if (previewGenerationRef.current.isCurrent(generation) && previewActiveRef.current) setResolvingPreviewId(null);
    }
  }, [isChat, hasWorkspace, workspaceId, sessionId]);

  /** 延后一拍执行自动展开：避免 effect 内同步 setState；定时器登记以便失活/卸载时清除并重核可见身份。 */
  const schedulePreviewOpen = useCallback(function schedulePreviewOpen(previewId: string) {
    const timerId = window.setTimeout(function openScheduledPreview() {
      previewTimersRef.current.delete(timerId);
      if (!previewActiveRef.current) return;
      void openPreviewDelivery(previewId);
    }, 0);
    previewTimersRef.current.add(timerId);
  }, [openPreviewDelivery]);

  /** Work 弹窗内置打开：POST open-link 校验并打开面板；取消/退出时中止请求并回滚本次导航。 */
  const openPreviewLink = useCallback(async function openPreviewLink(url: string, signal?: AbortSignal): Promise<string | undefined> {
    const endpoint = getWorkspaceSessionUrl(workspaceId, sessionId, "/previews/open-link");
    if (isChat || !hasWorkspace || !endpoint) return "预览仅在 Work 任务中可用";
    const generation = previewGenerationRef.current.next();
    // 手动打开是用户显式选择：淘汰此刻已存在的自动候选，迟到的自动结果不得覆盖（AC-7）。
    panelPreviewIdRef.current = null;
    markUserPreviewAction({ suppressTurn: false });
    // 取消只回滚本次请求打开的解析态，不覆盖用户已经切到的其他目标（AC-7）。
    const previousState = previewRef.current.sessionId === sessionId ? previewRef.current.state : closedPreview();
    const resolveState = startPreviewResolve(null);
    let settled = false;
    signal?.addEventListener("abort", function cancelPreviewNavigation() {
      if (settled) return;
      previewGenerationRef.current.next();
      setPreview(function restore(current) {
        return current.state === resolveState ? { sessionId: current.sessionId, state: previousState } : current;
      });
    }, { once: true });
    setRightView("closed");
    setResolvingPreviewId(null);
    setPreview({ sessionId, state: resolveState });
    setPreviewLeftRatio(previewRatioMemoryRef.current.get(sessionId) ?? 50);
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url }), signal });
      const payload = await response.json().catch(function emptyBody() { return {}; }) as { code?: string; error?: string; hostLabel?: string; navigationUrl?: string; sandboxProfile?: string };
      if (!previewGenerationRef.current.isCurrent(generation) || !previewActiveRef.current || signal?.aborted) return "预览请求已被新操作取代";
      if (!response.ok || !payload.navigationUrl || !payload.hostLabel) {
        const message = payload.error || "预览目标当前无法在宿主内打开";
        setPreview(function fail(current) { return { sessionId: current.sessionId, state: previewFailed(current.state, message) }; });
        return message;
      }
      setPreview({ sessionId, state: previewTargetReady({ source: "user_link", hostLabel: payload.hostLabel, navigationUrl: payload.navigationUrl, sandboxProfile: payload.sandboxProfile === "strict_public" ? "strict_public" : "trusted_local", serviceState: "unchecked", canStop: false }) });
      // 弹窗关闭并恢复原焦点之后再聚焦侧栏工具栏（M13 人工验收焦点顺序）。
      window.setTimeout(function focusPreviewToolbar() { previewToolbarRef.current?.focus(); }, 0);
      return undefined;
    } catch {
      return signal?.aborted ? "预览请求已取消" : "预览面板连接失败，请稍后重试";
    } finally {
      // 本次导航已有结论：此后弹窗卸载触发的 abort 不再回滚已打开的面板。
      settled = true;
    }
  }, [isChat, hasWorkspace, workspaceId, sessionId, markUserPreviewAction]);

  /** 结果内切换按钮：本结果已显示时关闭，否则解析并切换到该结果（用户显式选择优先于旧自动候选）。 */
  const togglePreviewDelivery = useCallback(function togglePreviewDelivery(targetPreviewId: string) {
    const current = previewRef.current;
    if (current.sessionId === sessionId && current.state.target?.source === "tool_delivery" && current.state.target.previewId === targetPreviewId) {
      closePreviewPanel();
      return;
    }
    markUserPreviewAction({ suppressTurn: false });
    void openPreviewDelivery(targetPreviewId);
  }, [sessionId, closePreviewPanel, openPreviewDelivery, markUserPreviewAction]);

  /** 刷新按来源重走受限接口：工具交付重新 GET，手动链接重新 POST。 */
  const refreshPreview = useCallback(function refreshPreview() {
    const target = previewRef.current.state.target;
    if (!target) return;
    if (target.source === "tool_delivery" && target.previewId) void openPreviewDelivery(target.previewId);
    else if (target.source === "user_link") void openPreviewLink(target.navigationUrl);
  }, [openPreviewDelivery, openPreviewLink]);

  /** 停止该引用拥有的受管 Job；取得确认终态后才提示"服务已停止"并关闭面板。 */
  const stopPreviewJob = useCallback(async function stopPreviewJob() {
    const target = previewRef.current.state.target;
    if (!target?.previewId) return;
    const endpoint = getWorkspaceSessionUrl(workspaceId, sessionId, "/previews/" + encodeURIComponent(target.previewId) + "/stop");
    if (!endpoint) return;
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (!response.ok) { notice.error("预览服务停止失败"); return; }
      closePreviewPanel();
      notice.success("服务已停止");
    } catch {
      notice.error("预览服务停止失败");
    }
  }, [workspaceId, sessionId, closePreviewPanel, notice]);

  /** 拖动/键盘调整左栏比例并写入会话内存（不进入 Runtime、SSE、History 或 settings）。 */
  const handlePreviewLeftRatioChange = useCallback(function handlePreviewLeftRatioChange(nextRatio: number) {
    setPreviewLeftRatio(nextRatio);
    if (sessionId) previewRatioMemoryRef.current.set(sessionId, nextRatio);
  }, [sessionId]);

  /** iframe load：只结束等待动画。 */
  const handlePreviewLoad = useCallback(function handlePreviewLoad() {
    setPreview(function markLoaded(current) { return { sessionId: current.sessionId, state: previewLoaded(current.state) }; });
  }, []);

  /** 界面等待超时：保留 iframe 与手动入口，不断言被 CSP 阻止。 */
  const handlePreviewEmbeddingTimeout = useCallback(function handlePreviewEmbeddingTimeout() {
    setPreview(function markUnknown(current) { return { sessionId: current.sessionId, state: previewEmbeddingUnknown(current.state) }; });
  }, []);

  /** 将 RAG 的已持久化证据独立为 Turn 的 Evidence 分区，不混入 Runtime 工具输出。 */
  const renderEvidence = useCallback(function renderEvidence(sources?: SourceItem[]): ReactNode {
    if (!showSources || !sources?.some(isDisplayableSource)) return null;
    return (
      <section className="mt-3 space-y-1 border-t-2 border-ink pt-2 text-xs">
        <p className="text-[10px] font-semibold tracking-widest text-accent">EVIDENCE</p>
        {sources.filter(isDisplayableSource).slice(0, 3).map((source, index) => {

          const fileName = source.metadata?.fileName || "";
          const pageNumber = source.metadata?.pageNumber;
          return (
            <div key={index} className="border-2 border-ink bg-card px-3 py-2">
              <div>
                来源：<span className="text-accent">{fileName}</span>
                {pageNumber ? ` · 第${pageNumber} 页` : ""}
                {source.metadata?.title ? ` · ${source.metadata.title}` : ""}
              </div>

            </div>
          );
        })}
      </section>
    );
  }, [showSources]);

  /** 压缩期间在原回合就地显示状态，成功后通过正式 History 更新分割线和用量。 */
  async function compactContext(): Promise<void> {
    if (isChat || compactRequest.current) return;
    setCompactConfirmOpen(false);
    if (loading || stopping || activeTurnId || awaitingApprovalRef.current || awaitingUserInputRef.current || pendingApproval || pendingUserQuestion) {
      notice.warning("当前回合仍在运行或等待操作，结束后再压缩。");
      return;
    }
    if (!sessionId) { notice.warning("无可压缩历史，已保留当前上下文。"); return; }
    if (!canWrite) { notice.warning("当前会话暂不可压缩。"); return; }
    const turnId = messages.findLast(function reply(m) { return m.role === "assistant" && !!m.turnId; })?.turnId;
    compactRequest.current = true;
    setCompacting({ sessionId, turnId });
    try {
      const response = await fetch(getWorkspaceSessionUrl(workspaceId, sessionId, "/messages")!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation: "compact", turnId }),
      });
      const payload = await response.json().catch(function empty() { return {}; }) as {
        outcome?: "changed" | "skipped"; reason?: "no_compactable_history"; contextUsage?: ContextUsageView | null; error?: string;
      };
      if (currentSessionIdRef.current !== sessionId || currentWorkspaceIdRef.current !== workspaceId) return;
      if (!response.ok) throw new Error(payload.error || "请稍后重试");
      if (payload.outcome === "skipped") {
        notice.warning(payload.reason === "no_compactable_history" ? "无可压缩历史，已保留当前上下文。" : "上下文无需压缩。");
        return;
      }
      if (payload.outcome !== "changed") throw new Error("服务未确认压缩结果");
      setContextUsage(payload.contextUsage ?? undefined);
      if (!await loadHistory(sessionId, undefined, true)) notice.warning("上下文已压缩，历史刷新失败，请重新打开会话。");
    } catch (error) {
      if (currentSessionIdRef.current === sessionId && currentWorkspaceIdRef.current === workspaceId) notice.error("上下文压缩失败。" + (error instanceof Error ? error.message : ""));
    } finally {
      compactRequest.current = false;
      setCompacting(undefined);
    }
  }

  /** 切换工作区只保留纯文本草稿，附件、固定/显式 Skill 等引用必须重新选择。 */
  useEffect(function clearWorkspaceScopedDraftReferences() {
    setFileMentions([]);setFileLocation(undefined);setDiffTarget(undefined);
    setSelectedFiles([]);
    setQuotes([]);
    setSelectedSkills([]);
    setPinnedSkills([]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 依赖数组与原 page.tsx 一致：仅在工作区切换时清空引用，setter 为稳定引用无需列入。
  }, [workspaceId]);

  const previousDraftSessionRef = useRef(sessionId);
  /** 切换会话时不把未发送的文件带入其他会话；首次创建保留同一草稿槽。 */
  useEffect(function clearSessionScopedFiles() {
    const createdFromDraft = !previousDraftSessionRef.current && Boolean(sessionId) && locallyCreatedSessionRef.current === sessionId;
    previousDraftSessionRef.current = sessionId;
    if (!isChat && !createdFromDraft){setSelectedFiles([]);setQuotes([]);setFileMentions([]);setFileLocation(undefined);setDiffTarget(undefined);}
  }, [isChat, sessionId]);

  /** 会话/任务切换或实例失活：取消在途导航、清除待执行定时器并关闭面板；结果与比例保留，回来不补打开（判定 7/AC-5）。 */
  useEffect(function closePreviewOnSessionChange() {
    if (!active) clearPreviewTimers();
    setPreview(function closeIfHidden(current) {
      if ((current.sessionId === sessionId && active) || current.state.phase === "closed") return current;
      previewGenerationRef.current.next();
      setResolvingPreviewId(null);
      return { sessionId: current.sessionId, state: closedPreview() };
    });
  }, [sessionId, active, clearPreviewTimers]);

  /** 卸载清理：作废在途导航并清除待执行定时器，隐藏实例的迟到响应不会再落地面板（AC-5）。 */
  useEffect(function cleanupPreviewOnUnmount() {
    const generation = previewGenerationRef.current;
    return function cleanup() {
      generation.next();
      clearPreviewTimers();
    };
  }, [clearPreviewTimers]);

  /** 同步工具交付候选快照：用户动作以此刻已存在的候选为边界，动作之后的新请求仍按实时规则判定（AC-7）。 */
  useEffect(function syncPreviewCandidates() {
    previewCandidatesRef.current = listPreviewCandidates(presentation);
    previewStartedCallsRef.current = listStartedPreviewCalls(presentation);
  }, [presentation]);

  /** now 交付自动展开：仅活动轮与可见实例展开；后台到达、被用户动作淘汰或本轮已关闭的候选只留结果入口（判定 2/4/5/6）。 */
  useEffect(function autoOpenNowDeliveries() {
    if (isChat || !activeTurnId) return;
    const visible = canAutoOpenPreview({
      active,
      readOnly: Boolean(readOnlyReason),
      documentVisible: typeof document === "undefined" || document.visibilityState === "visible",
    });
    for (const item of presentation.items) {
      if (item.kind !== "tool_call" || item.state !== "completed" || item.turnId !== activeTurnId) continue;
      const detail = item.detail;
      if (detail?.kind !== "open_preview" || detail.openWhen !== "now") continue;
      // 宿主无法证明服务归属时只保留结果入口，不自动展开（R1）。
      if (detail.autoOpen === false) continue;
      const admitted = admitAutoOpenPreview({
        suppression: previewSuppressionRef.current,
        consumed: autoOpenedPreviewRef.current,
        turnId: item.turnId,
        previewId: detail.previewId,
        callId: item.callId,
        visible,
      });
      if (admitted) schedulePreviewOpen(detail.previewId);
    }
  }, [presentation, activeTurnId, active, isChat, readOnlyReason, sessionId, schedulePreviewOpen]);

  /** Live 轮次追踪：start/continue/恢复置位期间记录轮次，供 after_turn 终态评估区分实时与历史回放。 */
  useEffect(function trackLiveTurns() {
    if (!activeTurnId) return;
    liveTurnIdsRef.current.add(activeTurnId);
  }, [activeTurnId]);

  /** after_turn 自动展开：仅本挂载 Live 轮的精确正常终态评估一次；后台/文档隐藏完成、被用户动作淘汰或本轮已关闭的候选只留结果尾部入口（判定 2/3/5/6/7）。 */
  useEffect(function autoOpenAfterTurnDeliveries() {
    if (isChat) return;
    const visible = canAutoOpenPreview({
      active,
      readOnly: Boolean(readOnlyReason),
      documentVisible: typeof document === "undefined" || document.visibilityState === "visible",
    });
    for (const item of presentation.items) {
      if (item.kind !== "turn_summary" || item.state !== "completed") continue;
      if (!liveTurnIdsRef.current.has(item.turnId)) continue;
      const delivery = evaluateAfterTurnCandidate(presentation, item.turnId);
      if (!delivery || delivery.autoOpen === false) continue;
      const admitted = admitAutoOpenPreview({
        suppression: previewSuppressionRef.current,
        consumed: autoOpenedPreviewRef.current,
        turnId: item.turnId,
        previewId: delivery.previewId,
        callId: delivery.callId,
        visible,
      });
      if (!admitted) continue;
      // 延后一拍触发，避免 effect 内同步 setState 造成级联渲染；终态评估仍在本效果内一次性完成。
      schedulePreviewOpen(delivery.previewId);
    }
  }, [presentation, isChat, active, readOnlyReason, schedulePreviewOpen]);

  /** 复制用户 Prompt 或模型回复，并为浏览器权限失败提供明确的短暂反馈。 */
  async function handleCopyMessage(messageId: string, content: string, label: "Prompt" | "回复"): Promise<void> {
    try {
      if (!navigator.clipboard) throw new Error("CLIPBOARD_UNAVAILABLE");
      await navigator.clipboard.writeText(content);
      setCopiedMessageId(messageId);
      window.setTimeout(() => setCopiedMessageId((current) => current === messageId ? null : current), 1600);
      notice.success(`${label} 已复制`);
    } catch {
      notice.error("复制失败，请检查浏览器剪贴板权限");
    }
  }

  /** 在历史消息气泡内创建独立草稿；后续发送始终创建新消息，不改写历史。 */
  function handleEditPrompt(messageId: string, content: string) {
    setEditingPrompt({ messageId, content:isChat?content:replyQuoteDisplay(content).prompt });
  }

  /** 发送气泡内编辑后的 Prompt，并立即退出历史编辑状态。 */
  async function handleResendEditedPrompt(){
    if(!editingPrompt || loading || !canWrite)return;
    if(isChat){setEditingPrompt(null);void handleSend(editingPrompt.content);return;}
    const url=getWorkspaceSessionUrl(workspaceId,sessionId,"/messages");
    if(!url)return;
    try{
      const response=await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({operation:"resend",messageId:editingPrompt.messageId,content:editingPrompt.content})});
      if(!response.ok)throw new Error();
      const receipt=await response.json();
      if(currentWorkspaceIdRef.current!==workspaceId || currentSessionIdRef.current!==sessionId)return;
      setEditingPrompt(null);await loadHistory(sessionId);
      if(typeof receipt.turnId==="string")void observeHostStartedTurn(sessionId,receipt.turnId);
    }catch{notice.error("重发未确认，请核对当前会话记录。");}
  }

  /** 消息链路的预览接线；对象引用随面板状态变化，驱动新旧回答 memo 刷新。 */
  const workPreviewView = useMemo(function buildWorkPreviewView(): WorkPreviewViewProps | undefined {
    if (isChat) return undefined;
    const target = preview.sessionId === sessionId ? preview.state.target : null;
    return {
      panelPreviewId: preview.state.phase !== "closed" && target?.source === "tool_delivery" ? target.previewId ?? null : null,
      resolvingPreviewId: preview.sessionId === sessionId ? resolvingPreviewId : null,
      onTogglePreview: togglePreviewDelivery,
      onOpenInPreview: openPreviewLink,
    };
  // preview 进入依赖：面板打开/关闭/换目标都刷新消息链路的按钮状态。
  }, [isChat, sessionId, preview, resolvingPreviewId, togglePreviewDelivery, openPreviewLink]);

  const pendingApprovals = (isChat || readOnlyReason ? [] : presentation.items).filter((item): item is ApprovalItem => item.kind === "approval" && item.state === "required");
  const pendingApproval = pendingApprovals[pendingApprovals.length - 1];
  const approvalDeadline=pendingApproval?.expiresAt;
  const approvalId=pendingApproval?.approvalId;
  /** 到期或回到等待中的会话时重读宿主，沿用已有恢复按钮和审批收起逻辑。 */
  function observeApprovalState(){
    if(!active || !sessionId || !approvalId || presentation.sessionId!==sessionId)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    let reading=false;
    async function refresh(){
      if(controller.signal.aborted || reading)return;
      reading=true;
      try{await loadHistory(sessionId,undefined,true,controller.signal);}
      finally{
        reading=false;
        if(!controller.signal.aborted && approvalDeadline!==undefined && Date.now()>=approvalDeadline){
          clearTimeout(timer);timer=setTimeout(refresh,5000);
        }
      }
    }
    function visible(){if(document.visibilityState==="visible")refresh();}
    if(approvalDeadline!==undefined)timer=setTimeout(refresh,Math.max(0,approvalDeadline-Date.now()));
    document.addEventListener("visibilitychange",visible);
    window.addEventListener("focus",refresh);
    return function stop(){controller.abort();clearTimeout(timer);document.removeEventListener("visibilitychange",visible);window.removeEventListener("focus",refresh);};
  }
  useEffect(observeApprovalState,[active,sessionId,presentation.sessionId,approvalId,approvalDeadline,loadHistory]);
  const pendingUserQuestions = (isChat || readOnlyReason ? [] : presentation.items).filter((item): item is UserQuestionItem => item.kind === "user_question" && item.state === "required");
  const pendingUserQuestion = pendingUserQuestions[pendingUserQuestions.length - 1];
  const todoTurnId = activeTurnId || pendingApproval?.turnId || pendingUserQuestion?.turnId;

  /** Diff 入口统计：消费全部 Turn 的安全 diff 事实求和（G1）；无编辑时为 undefined，入口隐藏。只读历史会话仍可查看（第七节契约）。 */
  // 旧历史缺少启动事实、或分叉包含继承轮时，只以真实 turnId 标注，避免局部序号冒充全会话轮号。
  const starts=presentation.turnStartedAt;
  const diffTurnStarts=useMemo(function completeTurnStarts(){
    if(!starts || messages.some(function missing(m){return m.inherited || (m.turnId && !starts[m.turnId]);}))return;
    return Object.keys(presentation.lastSeqByTurn).every(function known(id){return !!starts[id];})?starts:undefined;
  },[starts,messages,presentation.lastSeqByTurn]);

  /** 将焦点交给用户主动选择查看的审批卡，不在 FreeScroll 时强制抢占阅读位置。 */
  function focusPendingApproval(): void {
    if (!pendingApproval) return;
    const approvalElement = document.getElementById(`approval-${pendingApproval.approvalId}`);
    if(approvalElement)jumpToReading(approvalElement);
    const action = approvalElement?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    action?.focus({preventScroll:true});
  }

  /** 将焦点交给待回答的问题卡，不在 FreeScroll 状态下自动抢占用户阅读位置。 */
  function focusPendingUserQuestion(): void {
    if (!pendingUserQuestion) return;
    const questionElement = document.getElementById(`user-question-${pendingUserQuestion.requestId}`);
    if(questionElement)jumpToReading(questionElement);
    questionElement?.querySelector<HTMLButtonElement>("[role='radio']")?.focus({preventScroll:true});
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      handleSend();
    }
  };

  const listedSession = sessionItems.find(function current(item){return item.workspaceId===workspaceId && item.id===sessionId;})?.session;
  const displayTitle = listedSession?.title || sessionMeta?.title || (sessionId ? "当前对话" : "新对话");

  const historyFeedback = historyError && sessionId ? <span role="alert" className="text-xs text-error">
    {historyError.message} {historyError.manualRetry && <button type="button" className="border-2 border-ink px-2" onClick={function retry(){void loadHistory(sessionId);}}>重新加载</button>}
  </span> : null;
  return (
    <WorkSessionActions.Provider value={isChat ? null : openWorkSession}><WorkFileActions.Provider value={isChat?null:{open:openWorkFile,undo(turn){if(!loading && !stopping && !compacting)void workUndo.open(turn);else notice.warning("请等待当前操作完成后再撤销。");},changes(turn){closePreviewPanel();setDiffTarget({turn});setRightView("changes");},async reveal(path){
      try{const response=await fetch(getWorkspaceSessionUrl(workspaceId,sessionId,"/reveal")!,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({path})});if(!response.ok)throw new Error();}
      catch{notice.error("无法在本机文件管理器中定位该文件");}
    }}}><div className="flex-1 min-h-0 flex flex-col bg-bg">
      {isChat && historyFeedback}

      {/* 父会话顶部的子任务活动条只显示状态与入口，不回显子会话输出。 */}
      {showThreadCollaborationUi && !isChat && threadTasksError && <p className="px-4 py-1 text-xs text-muted" role="status">协作任务状态暂不可读</p>}
      {showThreadCollaborationUi && !isChat && <ChildTaskStrip workspaceId={workspaceId} items={childTasks} />}

      {/* 消息列表与输入区：md+ 与 Diff/预览右侧面板并排；预览打开时按会话比例分配双栏 */}
      <div ref={diffRowRef} className="flex min-h-0 flex-1 flex-row">
        <WorkPreviewLayout
          containerWidth={diffRowWidth}
          leftRatio={previewLeftRatio}
          onLeftRatioChange={handlePreviewLeftRatioChange}
          active={previewOpen}
          narrow={previewOpen && !previewDual}
          panel={previewOpen ? (
            <WorkPreviewPanel
              state={preview.state}
              narrow={!previewDual}
              toolbarRef={previewToolbarRef}
              onLoad={handlePreviewLoad}
              onEmbeddingTimeout={handlePreviewEmbeddingTimeout}
              onRefresh={refreshPreview}
              onClose={closePreviewPanel}
              onStop={function stopPreview() { void stopPreviewJob(); }}
            />
          ) : null}
        >
      <WorkChatSurface enabled={!isChat && active && canWrite && !stopping} isChat={isChat} sessionId={sessionId} setQuotes={setQuotes} handleDrop={handleDrop}>
      {/* 顶部 */}
      <ChatPageHeader
        isChat={isChat}
        displayTitle={displayTitle}
        historyFeedback={historyReady && !isChat ? historyFeedback : undefined}
        handleSidebarToggle={handleSidebarToggle}
        workspaceId={workspaceId}
        sessionId={sessionId}
        sessionRevision={listedSession?.updatedAt}
        active={active}
        loading={loading}
        requestedJobId={requestedJobId}
        setRequestedJobId={setRequestedJobId}
        canWrite={canWrite}
        syncDatabase={syncDatabase}
        databaseSyncing={databaseSyncing}
        onOpenThreads={showThreadCollaborationUi ? () => setThreadsPanelOpen(true) : undefined}
        rightOpen={rightOpen}
        onRightToggle={function toggle(event){rightTrigger.current=event.currentTarget;if(sidebarOpen)closeSidebar();closePreviewPanel();setRightView(rightOpen?"closed":"start");}}
      />

      <ChatMessageList promptRail={!isChat && active && !rightOpen && !previewOpen} jumpToReading={jumpToReading} compactingTurnId={compacting?.sessionId===sessionId ? compacting.turnId : undefined} initialError={!isChat && !historyReady ? historyFeedback : undefined}
        uiContinuation={uiContinuation}
        isChat={isChat}
        messages={messages}
        sessionId={sessionId}
        loading={loading}
        submissionActivity={submissionActivity}
        currentRetrieval={currentRetrieval}
        knowledgeProgress={knowledgeProgress}
        storageQuota={storageQuota}
        setStorageQuotaPanelOpen={setStorageQuotaPanelOpen}
        pinnedSkills={pinnedSkills}
        getSkillDisplayName={getSkillDisplayName}
        togglePinnedSkill={togglePinnedSkill}
        presentation={presentation}
        refreshTransport={refreshTransport}
        isPinned={isPinned}
        unreadCount={unreadCount}
        showLatest={showLatest}
        pendingApproval={pendingApproval}
        pendingUserQuestion={pendingUserQuestion}
        focusPendingApproval={focusPendingApproval}
        focusPendingUserQuestion={focusPendingUserQuestion}
        containerRef={containerRef}
        contentRef={contentRef}
        handleScroll={handleScroll}
        workspaceId={workspaceId}
        workspace={workspace}
        canWrite={canWrite}
        showProcess={showProcess}
        renderEvidence={renderEvidence}
        activity={activity}
        setRequestedJobId={setRequestedJobId}
        handleApproval={handleApproval}
        handleUserQuestion={handleUserQuestion}
        stopping={stopping}
        cancelCurrentTurn={cancelCurrentTurn}
        handleContinueTurn={handleContinueTurn}
        editingPrompt={editingPrompt}
        setEditingPrompt={setEditingPrompt}
        handleResendEditedPrompt={handleResendEditedPrompt}
        handleCopyMessage={handleCopyMessage}
        copiedMessageId={copiedMessageId}
        handleEditPrompt={handleEditPrompt}
        setSelectedImage={setSelectedImage}
        readOnlyReason={readOnlyReason}
        workPreview={workPreviewView}
      />

      {!isChat && <div className="relative mx-auto w-full max-w-3xl">
        {(workUndo.working || workUndo.feedback) && <p role="status" className="px-3 py-1 text-xs text-muted">{workUndo.working ? "正在核对撤销…" : workUndo.feedback}</p>}
        <Popconfirm above open={active && !!workUndo.preview} title="撤销本轮修改" description={<><p>确认撤销以下文件的修改？</p><ul className="max-h-40 list-disc overflow-auto break-all pl-4">{workUndo.preview?.files.map(function path(file, index) { return <li key={index}>{file}</li>; })}</ul></>}
          confirmText="确认撤销" cancelText="取消" onCancel={workUndo.cancel} onConfirm={function confirm() { void workUndo.confirm(); }}/>
      </div>}
      {/* 输入区：粗黑边框 + 直角 */}
      <ChatComposer workTodo={!isChat && todoTurnId && !stopping ? selectTurnTodoSnapshot(presentation, todoTurnId) : undefined} fileMentions={fileMentions} setFileMentions={setFileMentions}
        contextControl={!isChat?<WorkContextControl requestOpen={contextRequest} usage={contextUsage} canWrite={canWrite && !!sessionId && !activeTurnId && !pendingApproval && !pendingUserQuestion} compacting={compacting?.sessionId===sessionId} confirmOpen={compactConfirmOpen} setConfirm={setCompactConfirmOpen} compact={compactContext} focusInput={function focus(){textareaRef.current?.focus();}}/>:null}
        quotes={quotes} setQuotes={setQuotes} skillCatalog={skillCatalog} setSelectedSkills={setSelectedSkills}
        pendingInputs={pendingInputs}
        cancelPendingInput={cancelPendingInput}
         setInputDelivery={setInputDelivery}
         textareaRef={textareaRef}
         inputRef={composerInputRef}
         inputActionsRef={composerInputActionsRef}
        inputDeliveryNotice={inputDeliveryNotice}
        readOnlyReason={readOnlyReason}
        isChat={isChat}
        loading={loading}
        submissionActivity={submissionActivity}
        currentRetrieval={currentRetrieval}
        requestAbortRef={requestAbortRef}
        chatAttachments={chatAttachments}
        sessionId={sessionId}
        selectedFiles={selectedFiles}
        setSelectedFiles={setSelectedFiles}
        onOpenWorkspacePicker={onOpenWorkspacePicker}
        workspace={workspace}
        selectedSkills={selectedSkills}
        getSkillDisplayName={getSkillDisplayName}
        togglePinnedSkill={togglePinnedSkill}
        databaseEnabled={databaseEnabled}
        onRetrievalChange={onRetrievalChange}
        hasWorkspace={hasWorkspace}
        fileInputRef={fileInputRef}
        handleFileSelect={handleFileSelect}
        handleDragEnter={handleDragEnter}
        handleDragOver={handleDragOver}
        handleDragLeave={handleDragLeave}
        handleDrop={handleDrop}
        pendingUserQuestion={pendingUserQuestion}
        canWrite={canWrite && compacting?.sessionId!==sessionId}
         handleKeyDown={handleKeyDown}
        activeTurnId={activeTurnId}
        handleSend={handleSend}
        handleContinueTurn={handleContinueTurn}
        resumableMessageId={resumableMessageId}
        stopping={stopping}
        cancelCurrentTurn={cancelCurrentTurn}
        databaseSyncMessage={databaseSyncMessage}
        databaseSyncing={databaseSyncing}
        databaseSyncElapsedSeconds={databaseSyncElapsedSeconds}
        inputDelivery={inputDelivery}
      />
      </WorkChatSurface>
        </WorkPreviewLayout>
        {rightOpen && !rightOverlay && <DiffSidebarDivider width={diffSidebarWidth} onChange={setResizedRightWidth} bounds={{minPx: DIFF_SIDEBAR_MIN, maxPx: diffSidebarMax}} />}
        {!isChat && <aside aria-label="工作台右侧栏" hidden={!rightOpen} style={rightOverlay ? undefined : {width:diffSidebarWidth}} className={`${rightOpen ? "flex" : "hidden"} fixed inset-0 z-40 max-w-full flex-col bg-bg ${rightOverlay ? "w-full" : "max-md:!w-full md:static md:z-auto md:shrink-0 md:border-l-2"}`}>
          {rightOpen && <nav className="flex items-center gap-2 border-b p-2 text-sm">
            {rightView !== "start" && <button type="button" aria-label="返回开始" title="返回开始" className="grid size-8 place-items-center rounded-md hover:bg-hover" onClick={function home(){setRightView("start");}}><ArrowLeft size={16} aria-hidden="true" /></button>}
            <strong className="mr-auto">{rightView === "files" ? "工作区文件" : rightView === "changes" ? "Changes" : "开始"}</strong>
            <button type="button" aria-label="收起右侧栏" title="收起右侧栏" className="grid size-8 place-items-center rounded-md hover:bg-hover" onClick={closeDiffSidebar}><PanelRight size={18} aria-hidden="true" /></button>
          </nav>}
          {rightView==="start" && <div className="my-auto grid gap-3 p-4">
            <button type="button" className="flex items-center gap-3 rounded-md border border-ink/30 px-4 py-3 text-left hover:bg-hover" onClick={function changes(){setRightView("changes");}}><GitCompare size={18} aria-hidden="true" />Changes</button>
            <button type="button" className="flex items-center gap-3 rounded-md border border-ink/30 px-4 py-3 text-left hover:bg-hover disabled:opacity-50" disabled={!sessionId || !hasWorkspace} onClick={function files(){setRightView("files");}}><FolderTree size={18} aria-hidden="true" />工作区文件</button>
          </div>}
          <WorkFilePanel location={fileLocation} consumed={function consumed(){setFileLocation(undefined);}} add={function add(path){composerInputActionsRef.current?.addFile?.(path);}} url={getWorkspaceSessionUrl(workspaceId,sessionId,"/files")??""} visible={active && rightView==="files" && hasWorkspace}/>
          <DiffSidebar lastReplyTurnId={messages.findLast(function latestReply(m){return m.role==="assistant" && !m.inherited && !!m.turnId;})?.turnId} key={workspaceSessionKey} url={getWorkspaceSessionUrl(workspaceId,sessionId,"/changes")??""} target={diffTarget} open={active && diffSidebarOpen} onClose={closeDiffSidebar} width={diffSidebarWidth} turnStartedAt={diffTurnStarts} items={presentation.items} activeTurnId={activeTurnId} /></aside>}
      </div>
      {!isChat && <PermissionPanel workspaceId={workspaceId} sessionId={sessionId} open={permissionPanelOpen} onClose={() => setPermissionPanelOpen(false)} />}
      {showThreadCollaborationUi && !isChat && <ThreadCollaborationPanel workspaceId={workspaceId} sessionId={sessionId} open={threadsPanelOpen} onClose={() => setThreadsPanelOpen(false)} />}
      {storageQuotaPanelOpen && storageQuota && <StorageQuotaPanel open quota={storageQuota} onClose={() => setStorageQuotaPanelOpen(false)} onUpdated={updateStorageQuota} />}
      <ChatImagePreview sessionAttachment={!isChat} selectedImage={selectedImage} setSelectedImage={setSelectedImage} />
    </div></WorkFileActions.Provider></WorkSessionActions.Provider>
  );
}
