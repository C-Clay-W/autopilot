/** 展开原问题的真实答案，读取失败时可重试，旧数据只显示已有摘要。 */
import { useEffect, useState } from "react";
import type { UserQuestionItem } from "@autopilot-agent/presentation";

export default function WorkQuestionAnswers({ item, url }: { item: UserQuestionItem; url: string }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ answers?: { id: string; text: string }[]; failed?: boolean }>();
  /** 只在当前问题首次展开时读取，离开会话或关闭时取消请求。 */
  function load() {
    if (!open || result) return;
    const controller = new AbortController();
    async function read() {
      try {
        const response = await fetch(url + "?" + new URLSearchParams({ turn: item.turnId, request: item.requestId }), { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!controller.signal.aborted) setResult(data);
      } catch {
        if (!controller.signal.aborted) setResult({ failed: true });
      }
    }
    void read();
    return function leave() { controller.abort(); };
  }
  useEffect(load, [open, url, item.turnId, item.requestId, result]);
  const byId = new Map(result?.answers?.map(function entry(answer) { return [answer.id, answer.text]; }));
  return <details className="mt-3 border border-ink bg-card p-2 text-xs" onToggle={function toggle(event) { setOpen(event.currentTarget.open); }}>
    <summary className="cursor-pointer font-semibold">已回答 · {item.questions.length} 题</summary>
    {open && (result?.failed ? <p role="alert">读取答案失败。 <button type="button" className="underline" onClick={function retry() { setResult(undefined); }}>重试</button></p>
      : !result ? <p role="status">正在读取答案…</p>
        : <><dl className="mt-2 space-y-2">{item.questions.map(function answer(question) {
          return <div key={question.id}><dt>{question.question}</dt><dd className="whitespace-pre-wrap break-words text-muted">{byId.get(question.id) || "本题的原始答案不可用"}</dd></div>;
        })}</dl>
        {!byId.size && !!item.answerSummary?.selectedLabels.length && <p className="mt-2 text-muted">已保存的选项：{item.answerSummary.selectedLabels.join("、")}</p>}</>)}
  </details>;
}
