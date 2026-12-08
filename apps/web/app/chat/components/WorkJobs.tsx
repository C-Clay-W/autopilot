/** WorkJobs.tsx — Work 标题栏下的后台任务列表与安全合并输出。 */
"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { JobView } from "@autopilot-agent/core";
import { createWorkJobController, type WorkJobController, type WorkJobSnapshot } from "../work-job-controller";

interface WorkJobsProps {
  workspaceId: string;
  sessionId: string;
  active: boolean;
  turnRunning: boolean;
  sessionRevision?: number;
  requestedJobId?: string;
  onRequestedJobHandled?: () => void;
}

interface WorkJobsPanelProps {
  open: boolean;
  snapshot: WorkJobSnapshot;
  onToggle(): void;
  onRefresh(): void;
  onLoadMore(): void;
  onOpen(jobId: string): void;
  onClose(): void;
  onStop(jobId: string): void;
}

/** 将 Job 状态投影为稳定中文，不依赖颜色表达执行结果。 */
function getStatusLabel(status: JobView["status"]): string {
  if (status === "starting") return "正在启动";
  if (status === "running") return "运行中";
  if (status === "stopping") return "正在停止";
  if (status === "completed") return "已完成";
  if (status === "failed") return "执行失败";
  if (status === "stopped") return "已停止";
  return "执行状态已中断";
}

/** 标题栏下展开任务列表，单独选择输出，关闭时只释放浏览器读取。 */
export function WorkJobsPanel({ open, snapshot, onToggle, onRefresh, onLoadMore, onOpen, onClose, onStop }: WorkJobsPanelProps) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const outputRef = useRef<HTMLPreElement>(null);
  const activeCount = snapshot.activeCount ?? snapshot.jobs.filter(function isActive(job) { return job.status === "starting" || job.status === "running" || job.status === "stopping"; }).length;
  const totalCount = snapshot.totalCount ?? snapshot.jobs.length;
  const selected = snapshot.selected?.job ?? snapshot.jobs.find(function chosen(job) { return job.jobId === snapshot.selectedJobId; });
  const output = snapshot.selected?.output;
  const button = "shrink-0 border-2 border-ink px-2 py-1 text-xs hover:bg-ink hover:text-ink-on-dark disabled:opacity-50";

  /** 外部点击关闭时保留用户的新目标，键盘与关闭按钮返回打开时的入口。 */
  useEffect(function observePanel() {
    if (!open) return;
    restoreFocus.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : triggerRef.current;
    panelRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || panelRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return;
      onClose();
    }
    document.addEventListener("pointerdown", outside);
    return function release() { document.removeEventListener("pointerdown", outside); };
  }, [open, onClose]);

  /** 退出当前列表后恢复入口，Escape 不交给页面的停止快捷键。 */
  function closeAndFocus() {
    onClose();
    const source = restoreFocus.current;
    if (source?.isConnected && !source.closest("[hidden]")) source.focus();
    else triggerRef.current?.focus();
  }

  return <>
    {totalCount > 0 && <button
      ref={triggerRef}
      type="button"
      onClick={function toggle() { if (open) closeAndFocus(); else onToggle(); }}
      onKeyDown={function escape(event) {
        if (open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeAndFocus(); }
      }}
      className="inline-flex shrink-0 items-center gap-1.5 border-2 border-ink bg-card px-2 py-1 text-[10px] font-semibold hover:bg-ink hover:text-ink-on-dark"
      aria-controls={open ? id : undefined}
      aria-expanded={open}
      title={activeCount + " 个运行中"}
    >
      {activeCount > 0 && <span aria-hidden="true" className="inline-block h-3 w-3 animate-spin border-2 border-current border-t-transparent motion-reduce:animate-none" />}
      后台任务 · {totalCount}
    </button>}
    {snapshot.terminalNotice && <span className="sr-only" role="status">{snapshot.terminalNotice}</span>}
    {open && <section
      ref={panelRef}
      id={id}
      aria-label="后台任务"
      className="absolute inset-x-2 top-full z-30 mx-auto flex max-h-[min(22rem,55dvh)] min-w-0 max-w-3xl flex-col border-2 border-ink bg-card shadow-[4px_4px_0_var(--ink)]"
      onKeyDown={function escape(event) {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeAndFocus(); }
      }}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b-2 border-ink px-3 py-2">
        <h2 className="mr-auto text-xs font-bold">后台任务</h2>
        <button type="button" className={button} onClick={onRefresh}>刷新</button>
        <button type="button" className={button} onClick={closeAndFocus}>关闭</button>
      </div>
      <div className="min-h-0 overflow-y-auto px-3 pb-3">
        {snapshot.error && <p role="alert" className="pt-2 text-xs text-error">{snapshot.error}</p>}
        {!snapshot.jobs.length && snapshot.state !== "error" && <p className="pt-2 text-xs text-muted">{snapshot.state === "idle" || snapshot.state === "loading" ? "正在读取后台任务…" : "没有后台任务记录"}</p>}
        <ul aria-label="后台任务列表" className="divide-y divide-ink/20">
          {snapshot.jobs.map(function row(job) {
            const selectedRow = job.jobId === snapshot.selectedJobId;
            const stopping = job.jobId === snapshot.stoppingJobId;
            return <li key={job.jobId} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-xs">
              <span className="min-w-0 [overflow-wrap:anywhere]">Job {job.jobId}</span>
              <span className={job.status === "failed" || job.status === "interrupted" ? "text-error" : "text-muted"}>{getStatusLabel(job.status)}</span>
              <button type="button" aria-pressed={selectedRow} className={button} onClick={function inspect() { onOpen(job.jobId); }}>查看输出</button>
              {job.canStop && <button type="button" className={button} disabled={Boolean(snapshot.stoppingJobId)} onClick={function stop() { onStop(job.jobId); }}>{stopping ? "正在停止…" : "停止此 Job"}</button>}
            </li>;
          })}
        </ul>
        {snapshot.nextPageCursor && <button type="button" className={button} onClick={onLoadMore}>加载更多</button>}
        {snapshot.stopError && <p className="pt-2 text-xs text-error [overflow-wrap:anywhere]" role="alert">Job {snapshot.stopError.jobId} · {snapshot.stopError.message}</p>}
        {snapshot.selectedJobId && <section aria-label="后台任务详情" className="min-w-0 border-t-2 border-ink pt-2">
          <h3 className="text-xs font-bold [overflow-wrap:anywhere]">Job {snapshot.selectedJobId}</h3>
          {selected && <p className="text-xs text-muted">{getStatusLabel(selected.status)}{selected.exitCode !== undefined ? " · 退出码 " + selected.exitCode : ""} · 耗时 {Math.max(0, Math.floor(((selected.finishedAt ?? selected.updatedAt) - selected.startedAt) / 1000))} 秒</p>}
          {selected?.controlState === "foreign_owner" && <p className="text-xs text-muted">任务由其他运行实例持有，当前仅可查看。</p>}
          {selected?.controlState === "owner_unknown" && <p className="text-xs text-error">任务所有权无法确认，当前不能停止。</p>}
          {selected?.outputTruncated && <p className="text-xs text-muted">日志已按安全窗口截断，仅显示可用内容。</p>}
          {(output?.stdout.resetRequired || output?.stderr.resetRequired) && <p className="text-xs text-muted">日志游标已重置，已切换到当前安全窗口。</p>}
          {(output?.stdout.gap || output?.stderr.gap) && <p className="text-xs text-muted">较早输出不可用，日志存在缺口。</p>}
          {snapshot.detailError && <div className="py-2 text-xs text-error" role="alert">{snapshot.detailError} <button type="button" className={button} onClick={function retry() { onRefresh(); }}>重试</button></div>}
          {output ? <>
            <button type="button" className={button + " my-2"} onClick={function scrollToLatest() { const log = outputRef.current; if (log) log.scrollTop = log.scrollHeight; }}>回到最新</button>
            <pre ref={outputRef} tabIndex={0} aria-label="合并输出" className="max-h-56 max-w-full overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] border-2 border-ink bg-bg p-2 text-[11px]">{[output.stdout.text, output.stderr.text].filter(Boolean).join("\n") || "暂无输出"}</pre>
          </> : !snapshot.detailError && <p className="text-xs text-muted">正在读取任务输出…</p>}
        </section>}
      </div>
    </section>}
  </>;
}
/** 绑定一个 Work Session 控制器；只有当前可见实例会发起轮询。 */
export default function WorkJobs({ workspaceId, sessionId, active, turnRunning, sessionRevision, requestedJobId, onRequestedJobHandled }: WorkJobsProps) {
  const controller = useMemo<WorkJobController>(function createController() {
    return createWorkJobController({ workspaceId, sessionId });
  }, [workspaceId, sessionId]);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [visible, setVisible] = useState(function initialVisibility() { return typeof document === "undefined" || document.visibilityState !== "hidden"; });
  const [panelOpen, setPanelOpen] = useState(false);
  const observedRevision = useRef(sessionRevision);

  /** 列表关闭时释放选中日志订阅，后台进程仍归 Runtime。 */
  const close = useCallback(function close() {
    setPanelOpen(false);
    controller.close();
  }, [controller]);

  /** 页面可见性变化只暂停/恢复读取，不影响后台 Job。 */
  useEffect(function watchVisibility() {
    function updateVisibility(): void { setVisible(document.visibilityState !== "hidden"); }
    document.addEventListener("visibilitychange", updateVisibility);
    window.addEventListener("focus", updateVisibility);
    return function removeVisibilityListeners() {
      document.removeEventListener("visibilitychange", updateVisibility);
      window.removeEventListener("focus", updateVisibility);
    };
  }, []);

  /** 当前 Work、Turn 和可见性变化时校准轮询策略。 */
  useEffect(function updatePolling() {
    controller.setActive(active, turnRunning, visible);
    if (!active) close();
  }, [active, close, controller, turnRunning, visible]);

  /** 协作短回合可能从未被浏览器看到运行中，目录更新也触发一次校准。 */
  useEffect(function reconcileSessionRevision() {
    if (active && observedRevision.current !== sessionRevision) void controller.refresh();
    observedRevision.current = sessionRevision;
  }, [active, controller, sessionRevision]);

  /** 工具结果中的安全 Job ID 只用于打开 scoped 详情，不绕过列表或 Route 归属。 */
  useEffect(function openRequestedJob() {
    if (requestedJobId===undefined || !active) return;
    setPanelOpen(true);
    if(requestedJobId)void controller.open(requestedJobId);else void controller.refreshOpen();
    onRequestedJobHandled?.();
  }, [active, controller, onRequestedJobHandled, requestedJobId]);

  /** 组件身份切换或卸载时清除本实例请求与 timer。 */
  useEffect(function disposeController() {
    return function dispose() { controller.dispose(); };
  }, [controller]);

  return <WorkJobsPanel open={active && panelOpen} snapshot={snapshot} onToggle={function show() { setPanelOpen(true); void controller.refresh(); }} onRefresh={function refresh() { void controller.refreshOpen(); }} onLoadMore={function loadMore() { void controller.loadMore(); }} onOpen={function open(jobId) { void controller.open(jobId); }} onClose={close} onStop={function stop(jobId) { void controller.stop(jobId); }} />;
}
