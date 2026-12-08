// Work 样例插件入口：只组合 Desktop 本地控件并消费安全投影，不依赖 Next 或 Node。
import { useEffect, useRef, useState } from "react";
import { getPresentationCopy, selectTurnTimeline, type AgentPresentationState, type ToolCallItem } from "@autopilot-agent/presentation";
import { Button } from "../../src/renderer/components/ui/button";
import { Card, CardContent, CardHeader } from "../../src/renderer/components/ui/card";
import type { WorkRequest, WorkSampleBridge, WorkSampleContext, WorkSnapshot, WorkSubscription } from "../../src/shared/work/work-plugin-contract";
import { samplePrompt } from "./replay-fixture";

const statusLabels = { idle: "尚未开始", running: "正在回放", completed: "回放完成", cancelled: "已停止回放", failed: "回放失败" };

/** 工具行沿用 Web 的名称、状态与安全明细层次，控件及主题适配 Desktop。 */
function SampleTool({ tool }: { tool: ToolCallItem }) {
  const [expanded, setExpanded] = useState(false);
  const detail = tool.detail?.kind === "read_file" ? tool.detail : undefined;
  const contentId = `sample-tool-${tool.callId}`;
  return <section className="rounded-md border border-border p-3">
    <Button variant="ghost" className="h-auto w-full justify-between whitespace-normal text-left" onClick={function toggle() { setExpanded(!expanded); }} aria-expanded={expanded} aria-controls={contentId}>
      <span>{tool.toolName} · {tool.resultSummary || tool.target || getPresentationCopy(tool.titleKey)}</span>
      <span className={tool.state === "completed" ? "text-success" : "text-muted"}>{tool.state === "completed" ? "✓ 已完成" : "正在执行"} {expanded ? "▾" : "▸"}</span>
    </Button>
    {expanded && <div id={contentId} className="mt-2 space-y-1 px-3 text-sm text-muted">
      <p className="break-all">{tool.target}</p>
      {detail && <p>已读取第 {detail.startLine}–{detail.endLine} 行 · 共 {detail.totalLines} 行{detail.truncated ? " · 已截断" : ""}</p>}
      {!detail && <p>尚无结果明细</p>}
    </div>}
  </section>;
}

/** 使用 Web 同一公开 selector 保持过程正文、工具及最终正文顺序，不读取 raw result。 */
function SampleConversation({ presentation, turnId }: { presentation: AgentPresentationState; turnId: string }) {
  const timeline = selectTurnTimeline(presentation, turnId);
  return <div className="space-y-4">
    <div className="rounded-md bg-selected p-4"><p className="mb-2 text-xs text-muted">用户</p><p>{samplePrompt}</p></div>
    {timeline.map(function itemView(item) {
      if (item.kind === "assistant_answer") return <div key={item.id} className="whitespace-pre-wrap break-words"><p className="mb-2 text-xs text-muted">{item.channel === "process" ? "过程正文" : "回复正文"}</p>{item.content}</div>;
      if (item.kind === "tool_call") return <SampleTool key={item.id} tool={item} />;
      if (item.kind === "turn_summary") return <p key={item.id} className="border-t border-border pt-3 text-sm text-muted">{item.state === "completed" ? "本轮已完成" : item.state} · {item.toolCount} 次工具调用</p>;
      return null;
    })}
    {!timeline.length && <p className="text-sm text-muted">点击「开始回放」查看这一轮消息。</p>}
  </div>;
}

/** 显式挂载受限宿主接口；卸载只退订，继续执行由独立 Worker 所有。 */
export default function WorkSamplePlugin({ host }: { host: WorkSampleBridge }) {
  const [context, setContext] = useState<WorkSampleContext>();
  const [view, setView] = useState<WorkSnapshot>();
  const [hostFact, setHostFact] = useState<WorkSnapshot>();
  const [observing, setObserving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("正在连接样例宿主…");
  const subscription = useRef<WorkSubscription | undefined>(undefined);
  const mounted = useRef(false);

  /** revision 门禁避免订阅初始快照覆盖较新的推送；退订后只保留最后画面。 */
  function accept(snapshot: WorkSnapshot): void {
    if (!mounted.current) return;
    setView(function newer(previous) { return !previous || snapshot.revision >= previous.revision ? snapshot : previous; });
    setHostFact(function newer(previous) { return !previous || snapshot.revision >= previous.revision ? snapshot : previous; });
  }

  /** 重订阅从宿主当前快照恢复，不重新启动或重放 Turn。 */
  async function observe(target: WorkSampleContext): Promise<void> {
    const result = await host.subscribe({ apiVersion: target.apiVersion, workspaceId: target.workspaceId, sessionId: target.sessionId, turnId: target.turnId }, accept);
    if (!mounted.current) { await result.unsubscribe(); return; }
    subscription.current = result;
    if (result.reply.ok) { accept(result.reply.value); setObserving(true); setFeedback("正在订阅；退订不会停止回放。"); }
    else { setObserving(false); setFeedback(`${result.reply.error.code}：${result.reply.error.message}`); }
  }

  /** 首次进入仅建立观察，不自动执行回放。 */
  async function initialize(): Promise<void> {
    const result = await host.getContext();
    if (!mounted.current) return;
    if (!result.ok) { setFeedback(`${result.error.code}：${result.error.message}`); return; }
    document.documentElement.dataset.theme = result.value.theme;
    setContext(result.value);
    await observe(result.value);
  }

  /** 生命周期只管理观察者，刷新和卸载不提交取消请求。 */
  function connect(): () => void {
    mounted.current = true;
    void initialize();
    return function disconnect() { mounted.current = false; void subscription.current?.unsubscribe(); subscription.current = undefined; };
  }
  useEffect(connect, [host]);

  /** 所有按钮串行提交，操作异常保持固定错误回执。 */
  async function command(operation: WorkRequest["operation"], foreign = false): Promise<void> {
    if (!context) return;
    setBusy(true);
    const result = await host.request({ apiVersion: 1, workspaceId: foreign ? "sample-workspace-b" : context.workspaceId, sessionId: context.sessionId, turnId: context.turnId, requestId: crypto.randomUUID(), operation });
    if (result.ok) {
      setHostFact(function newer(previous) { return !previous || result.value.revision >= previous.revision ? result.value : previous; });
      if (observing) accept(result.value);
      setFeedback(operation === "cancel" && result.value.status === "running" ? "停止请求已接收，等待 Worker 确认。" : `宿主：${statusLabels[result.value.status]}，进度 ${result.value.sequence}/${result.value.totalEvents}。`);
    } else setFeedback(`${result.error.code}：${result.error.message}`);
    setBusy(false);
  }

  /** 退订只撤销当前观察；再次订阅使用同一工作区、Session 与 Turn。 */
  async function toggleObservation(): Promise<void> {
    if (!context) return;
    setBusy(true);
    if (observing) {
      const reply = await subscription.current?.unsubscribe();
      subscription.current = undefined;
      setObserving(false);
      setFeedback(reply && !reply.ok ? `${reply.error.code}：${reply.error.message}` : "已退订，消息画面保留在当前进度；Worker 继续回放。可读取宿主进度或重新订阅。");
    } else await observe(context);
    setBusy(false);
  }

  return <main className="mx-auto max-w-6xl space-y-6 p-6 text-ink">
    <header><h1 className="text-xl font-semibold">Work 插件回放样例</h1><p className="mt-2 text-sm text-muted">开发入口 · 固定数据 · 不调用模型 · 不写入真实会话</p></header>
    <Card><CardHeader><h2 className="font-semibold">回放与观察</h2><p className="text-sm text-muted">{context ? `${context.workspaceId} / ${context.sessionId} / ${context.turnId} · Host API v${context.apiVersion}` : "等待宿主身份"}</p></CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy || !context || hostFact?.status !== "idle"} onClick={function replay() { void command("replay"); }}>开始回放</Button>
          <Button variant="outline" disabled={busy || !context} onClick={function observeClick() { void toggleObservation(); }}>{observing ? "退订观察" : "重新订阅"}</Button>
          <Button variant="outline" disabled={busy || !context} onClick={function inspect() { void command("snapshot"); }}>读取宿主进度</Button>
          <Button variant="outline" disabled={busy || !context || hostFact?.status !== "running"} onClick={function cancel() { void command("cancel"); }}>停止回放</Button>
          <Button variant="outline" disabled={busy || !context} onClick={function foreignRequest() { void command("snapshot", true); }}>跨工作区请求</Button>
        </div>
        <p role="status" aria-live="polite" className="break-words text-sm">{feedback}</p>
        <p className="text-xs text-muted">观察：{observing ? "订阅中" : "未订阅"} · 画面序号：{view?.sequence ?? 0}/{view?.totalEvents ?? 8} · 最近读取宿主：{hostFact ? `${statusLabels[hostFact.status]} ${hostFact.sequence}/${hostFact.totalEvents}` : "未知"}</p>
      </CardContent>
    </Card>
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <Card><CardHeader><h2 className="font-semibold">插件消息</h2><p className="text-sm text-muted">工具结果可展开，退订时此画面冻结。</p>{hostFact?.status === "cancelled" && <p className="text-sm text-muted">回放已停止；下方保留停止前的消息画面，不代表工具仍在执行。</p>}{hostFact?.status === "failed" && <p role="alert" className="text-sm text-error">WORK_WORKER_FAILED：回放进程异常，请关闭样例后重新打开。</p>}</CardHeader><CardContent>{view && context && <SampleConversation presentation={view.presentation} turnId={context.turnId} />}</CardContent></Card>
      <Card><CardHeader><h2 className="font-semibold">Web 基线对照清单</h2><p className="text-sm text-muted">基线 {context?.baseline ?? "6d532414"} 的预期映射；此栏不是正在运行的 Web 页面。</p></CardHeader><CardContent className="space-y-4 text-sm">
        <ol className="list-decimal space-y-3 pl-5">
          <li>用户原文：{samplePrompt}</li>
          <li>过程正文：我先读取示例说明。</li>
          <li>一条 read_file 工具，完成后显示「已读取 3 行」。展开查看 sample/README.md、第 1–3 行、共 3 行，不展示文件原文。</li>
          <li>最终正文：这是 Desktop Work 插件回放样例。<br />本轮展示消息正文和一次工具调用结果，没有调用模型或读取文件。</li>
          <li>本轮已完成，1 次工具调用；过程正文和最终正文各一份。</li>
        </ol>
        <p className="text-muted">请与同时打开的「Web 展示基线 · 只读参考」窗口核对消息顺序、工具完成状态和展开明细。它使用固定提交的原版 Web 工具组件，原始事件与自测步骤见插件 README。</p>
        <p className="text-muted">每次打开只回放一轮。需要重做或检查停止时，关闭此独立开发窗口并重新运行启动命令。</p>
      </CardContent></Card>
    </div>
  </main>;
}
