// Web 只读对照窗口使用固定提交的原版工具展示组件；此开发夹具不进入插件入口。
import { createRoot } from "react-dom/client";
import { createPresentationState, replayPresentationInputs, selectTurnTimeline } from "@autopilot-agent/presentation";
import WebToolCard from "work-sample-web-baseline";
import { replayEvents, samplePrompt, sampleTarget, webBaseline } from "../../plugins/work-sample/replay-fixture";
import "./work-sample-reference.css";

const state = replayPresentationInputs(replayEvents.map(function input(envelope) { return { kind: "runtime_event" as const, envelope }; }), createPresentationState());

/** 对照与 Web replayWebPresentation 使用相同公开重放 API；只回放固定数据，不装配执行能力。 */
function WebReference() {
  return <main className="mx-auto max-w-3xl space-y-5 p-8">
    <header className="border-b border-ink pb-4"><h1 className="text-xl font-bold">Web 展示基线 · 只读参考</h1><p className="mt-2 text-xs text-muted">提交 {webBaseline} 的原版 ToolCard / ToolDetail；同组数据的完成画面。</p><p className="mt-2 text-xs text-muted">这是开发参考窗口，不是真实 Web 应用或会话；没有 Next 服务、模型或历史读写。</p></header>
    <section className="border border-ink p-4"><p className="mb-2 text-xs text-muted">用户</p>{samplePrompt}</section>
    {selectTurnTimeline(state, sampleTarget.turnId).map(function render(item) {
      if (item.kind === "tool_call") return <WebToolCard key={item.id} tool={item} />;
      if (item.kind === "assistant_answer") return <section key={item.id}><p className="mb-2 text-xs text-muted">{item.channel === "process" ? "过程正文" : "回复正文"}</p><p className="whitespace-pre-wrap">{item.content}</p></section>;
      if (item.kind === "turn_summary") return <p key={item.id} className="border-t border-ink pt-4 text-xs text-muted">本轮已完成 · {item.toolCount} 次工具调用</p>;
      return null;
    })}
  </main>;
}

createRoot(document.getElementById("root")!).render(<WebReference />);
