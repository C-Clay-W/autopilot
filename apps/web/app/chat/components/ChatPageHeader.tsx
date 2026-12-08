/** ChatPageHeader.tsx — Chat 与 Work 的标题栏和会话操作。 */
"use client";

import { PanelLeft, PanelRight } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import WorkJobs from "./WorkJobs";
import { showDevelopmentDatabaseSync } from "../chat-page-helpers";

/** Escape 关闭 Context 面板后恢复键盘焦点。 */
export function closeContextPanelOnEscape(
  event: Pick<KeyboardEvent, "key">,
  closePanel: () => void,
  contextButton: Pick<HTMLButtonElement, "focus"> | null,
): void {
  if (event.key !== "Escape") return;
  closePanel();
  contextButton?.focus();
}

interface ChatPageHeaderProps {
  isChat: boolean;
  displayTitle: string;
  historyFeedback?: React.ReactNode;
  handleSidebarToggle(): void;
  workspaceId: string;
  sessionId: string;
  sessionRevision?: number;
  active: boolean;
  loading: boolean;
  requestedJobId: string | undefined;
  setRequestedJobId: Dispatch<SetStateAction<string | undefined>>;
  canWrite: boolean;
  syncDatabase(): Promise<void>;
  databaseSyncing: boolean;
  rightOpen?: boolean;
  onRightToggle?: React.MouseEventHandler<HTMLButtonElement>;
  onOpenThreads?(): void;
}

/** 会话标题紧邻左栏开关，Work 操作位于标题右侧。 */
export default function ChatPageHeader({ isChat, displayTitle, historyFeedback, handleSidebarToggle, workspaceId, sessionId, sessionRevision, active, loading, requestedJobId, setRequestedJobId, canWrite, syncDatabase, databaseSyncing, rightOpen, onRightToggle, onOpenThreads }: ChatPageHeaderProps) {
  const rightLabel = rightOpen ? "收起右侧栏" : "展开右侧栏";
  return (
    <header className="relative flex min-h-12 shrink-0 items-center gap-2 border-b-2 border-ink px-2">
      <button type="button" aria-label="展开或收起会话列表" title="展开或收起会话列表" onClick={handleSidebarToggle} className="inline-flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent">
        <PanelLeft size={18} aria-hidden="true" />
      </button>
      <div className="flex min-w-0 flex-1 items-center gap-2 py-1">
        <span className="truncate text-sm text-muted" title={displayTitle}>{displayTitle}</span>{historyFeedback}
      </div>
      {!isChat && <div className="flex max-w-[60%] flex-wrap items-center justify-end gap-2 py-1">
        {sessionId && canWrite && <WorkJobs key={workspaceId + ":" + sessionId} workspaceId={workspaceId} sessionId={sessionId} sessionRevision={sessionRevision} active={active} turnRunning={loading} requestedJobId={requestedJobId} onRequestedJobHandled={function clearRequestedJob() { setRequestedJobId(undefined); }} />}
        {showDevelopmentDatabaseSync && <button type="button" onClick={function sync() { void syncDatabase(); }} disabled={!canWrite || databaseSyncing || loading} className="border-2 border-dashed border-accent px-2 py-1 text-[10px] font-semibold text-accent hover:bg-accent hover:text-ink-on-dark disabled:border-muted disabled:text-muted" title="仅开发环境：生成已配置数据库的本地只读快照">
          {databaseSyncing ? "同步中…" : "开发同步"}
        </button>}
        {sessionId && onOpenThreads && <button type="button" onClick={onOpenThreads} className="border-2 border-ink px-2 py-1 text-[10px] font-semibold hover:bg-ink hover:text-ink-on-dark" title="查看会话协作成员、消息交付与共享板">协作</button>}
      </div>}
      {!isChat && onRightToggle && <button type="button" aria-label={rightLabel} title={rightLabel} aria-expanded={rightOpen} onClick={onRightToggle} className="inline-flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent">
        <PanelRight size={18} aria-hidden="true" />
      </button>}
    </header>
  );
}
