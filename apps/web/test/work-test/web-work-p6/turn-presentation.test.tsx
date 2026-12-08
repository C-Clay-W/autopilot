/** 第六批定向回归，使用生产 Work 组件和持久事件适配。 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { createPresentationState, type AgentPresentationItem, type ToolCallItem } from "@autopilot-agent/presentation";
import { sanitizeEventForExternal, type AgentEvent, type AgentEventEnvelope } from "@autopilot-agent/core";
import TurnPresentation from "@/app/chat/components/TurnPresentation";
import ApprovalCard from "@/app/chat/components/ApprovalCard";
import MarkdownRenderer from "@/app/components/MarkdownRenderer";
import WorkEditedCard from "@/app/chat/components/WorkEditedCard";
import { replayWebPresentation, reduceWebPresentationEvent } from "@/lib/runtime-host/web-presentation-adapter";
import { toWebAgentEventDto } from "@/lib/runtime-host/web-ui-dto";

/** 使用可读唯一字样判断节点顺序和缺失。 */
function timeline(items: AgentPresentationItem[], manualStop = false, running = false) {
  const state = { ...createPresentationState(), items, turnId: "turn", activeOperation: running ? { kind: "tool" as const, id: "tool:now" } : undefined,
    executionByTurn: { turn: { elapsedMs: 3000 } } };
  return renderToStaticMarkup(createElement(TurnPresentation, {
    state, turnId: "turn", showThinking: true, manualStop, disabled: running,
    onApprovalDecision: function ignore() {}, onUserQuestionSubmit: async function ignore() {}, onUserQuestionCancel: function ignore() {},
  }));
}

/** 创建稳定的用例工具节点。 */
function tool(id: string, extras: Partial<ToolCallItem>): ToolCallItem {
  return { id: "tool:" + id, callId: id, kind: "tool_call", turnId: "turn", stepId: "step", toolName: "edit_file", profileKey: "edit", category: "edit", titleKey: "tool.edit.completed", state: "completed", ...extras };
}

it("正常完成收起过程、手动停止展开，当前工作时钟沿用累计秒数", function foldAndClock() {
  const process = { kind: "assistant_answer", id: "process", turnId: "turn", stepId: "step", channel: "process", content: "开工阶段字样" } as const;
  const final = { ...process, id: "final", channel: "final", content: "最后答复" } as const;
  const summary = { kind: "turn_summary", id: "summary", turnId: "turn", state: "completed", toolCount: 0, durationMs: 62000 } as const;
  const done = timeline([process, final, summary]);
  expect(done).toContain("Worked for 1m 2s");
  expect(done).toContain('aria-expanded="false"');
  expect(done).toContain("最后答复");
  expect(done).not.toContain("开工阶段字样");
  const stopped = timeline([process, final, { ...summary, state: "interrupted" }], true);
  expect(stopped).toContain("Stoped for 1m 2s");
  expect(stopped).toContain('aria-expanded="true"');
  expect(stopped).toContain("开工阶段字样");
  const active = timeline([tool("now", { state: "running", target: "workspace-target.txt" })], false, true);
  expect(active).toContain("Autopilot · 0m 3s");
  expect(active).toContain("lucide-terminal");
  expect(active).toContain("work-active-label");
  expect(active).toContain("workspace-target.txt");
});

it("思考和调用按序展开，Diff 初始折起，失败仅合并相邻同一步同因", function orderedTools() {
  const thought = { id: "thought", kind: "thinking", turnId: "turn", stepId: "step", summary: "安全思考摘要", state: "completed" } as const;
  const patch = tool("done", { target: "edited.txt", diff: { text: "SECRET_DIFF_BODY", added: 2, removed: 1 } });
  const failed = tool("bad-1", { state: "failed", errorCode: "EDIT_NOT_FOUND", target: "old-a.txt" });
  const moreFailed = { ...failed, id: "tool:bad-2", callId: "bad-2", target: "old-b.txt" } as const;
  const justDifferent = { ...failed, id: "tool:bad-3", callId: "bad-3", stepId: "next", target: "next.txt" } as const;
  const html = timeline([thought, patch, failed, moreFailed, justDifferent]);
  expect(html.indexOf("安全思考摘要")).toBeLessThan(html.indexOf("tool-body-done"));
  expect(html).toContain("2 次文件编辑失败");
  expect(html).toContain("next.txt");
  expect(html).not.toContain("3 次文件编辑失败");
  expect(html).not.toContain("SECRET_DIFF_BODY");
});

it("T4-01 安全回放区分缺失、编辑前缺读、非普通文件和原因未知", function fileFailures() {
  const samples = [
    ["read_file", "文件不存在"],
    ["read_file", "文件不存在"],
    ["read_file", "仅允许读取或写入普通文件"],
    ["edit_file", "先用 read_file 读取 private.txt 的待改范围，再用 edit_file 提交该范围内的精确文本"],
    ["edit_file", "edit_file 只能编辑已存在文件"],
    ["edit_file", "旧记录没有可靠原因 SECRET_REPORT"],
  ] as const;
  const envelopes = samples.map(function result([toolName, message], index): AgentEventEnvelope {
    const callId = "failure-" + index;
    const event: AgentEvent = { type: "tool_result", turnId: "turn", stepId: "same-step", callId, toolName, retryCount: 0, summary: "工具执行失败",
      result: { status: "error", toolName, callId, error: { code: "FILE_NOT_READ", message } } };
    return { seq: index + 1, sessionId: "session", turnId: "turn", timestamp: new Date(index * 1000).toISOString(), event: sanitizeEventForExternal(event) };
  });
  const html = timeline(replayWebPresentation(envelopes).items);
  expect(html).toContain("2 次 read_file 失败 · 文件不存在");
  expect(html.match(/文件不存在/g)?.length).toBeGreaterThan(3);
  expect(html).toContain("目标不是普通文件");
  expect(html).toContain("private.txt · 需先读取目标文件的待改范围");
  expect(html).toContain("文件访问失败，具体原因未记录");
  expect(html).not.toContain("SECRET_REPORT");
  expect(html).not.toContain("2 次文件编辑失败");
});

it("T4-02 混合组头按全部调用计数，组内依次保留读、读、Todo 和命令", function mixedCount() {
  const items = [
    tool("read-1", { toolName: "read_file", target: "first.txt" }),
    tool("read-2", { toolName: "read_file", target: "second.txt" }),
    tool("todo", { toolName: "todo_write", resultSummary: "清单已更新" }),
    tool("command", { toolName: "run_command", target: "node-command" }),
  ];
  const html = timeline(items);
  expect(html).toContain("4 次调用");
  const expanded = html.slice(html.indexOf("ml-6", html.indexOf("4 次调用")));
  expect(expanded.indexOf("first.txt")).toBeLessThan(expanded.indexOf("second.txt"));
  expect(expanded.indexOf("second.txt")).toBeLessThan(expanded.indexOf("清单已更新"));
  expect(expanded.indexOf("清单已更新")).toBeLessThan(expanded.indexOf("node-command"));
});

it("审批展开仅展示 Core 命令事实，选项及补充并交已接到 Work 卡", function approvalAndQuestion() {
  const html = renderToStaticMarkup(createElement(ApprovalCard, {
    approval: { id: "item", kind: "approval", turnId: "turn", callId: "id", approvalId: "approval", toolName: "run_command", state: "required",
      display: { operation: "执行命令", effect: "workspace", destructive: false, unknownScope: true, commandDetail: "example [REDACTED]", actionPreview: "example", allowedDecisions: ["allow_once", "deny"] } },
    onDecision: function ignore() {},
  }));
  expect(html).toContain("展开命令");
  expect(html).toContain("example [REDACTED]");
  expect(html).toContain("仅允许本次运行");
  expect(html).not.toContain("记住此命令");
  const question = timeline([{ id: "q", kind: "user_question", turnId: "turn", callId: "call", requestId: "req", state: "required",
    questions: [{ id: "q1", header: "配置", question: "选一个", options: [{ label: "A", description: "选项" }] }] }]);
  expect(question).toContain("可单独填写，也可补充所选答案");
});

it("持久手动压缩事件从实时和重开得到相同唯一标记和计数", function compactReplay() {
  const envelope: AgentEventEnvelope = { seq: 7, sessionId: "session", turnId: "turn", timestamp: "2026-12-03T04:00:00Z",
    event: { type: "context_usage_updated", turnId: "turn", manualCompacted: true, manualCompactTokens: { before: 200, after: 90 }, usage: null } };
  const wire = toWebAgentEventDto(envelope);
  expect(wire.timestamp).toBe(envelope.timestamp);
  const live = reduceWebPresentationEvent(createPresentationState(), wire, "session");
  const replay = replayWebPresentation([envelope, envelope]);
  expect(live.items).toEqual(replay.items);
  expect(replay.items).toMatchObject([{ kind: "context_notice", trigger: "manual", tokens: { before: 200, after: 90 } }]);
});

it("Work 依据链接只修显示，圆角横滚表格和合法中文括号均保留", function markdownPresentation() {
  const text = "依据：[最新进展](https://example.com)】【。保留【标记】。\n\n| 第一列 | 第二列 |\n|---|---|\n| 1 | 2 |";
  const work = renderToStaticMarkup(createElement(MarkdownRenderer, { content: text, work: true }));
  const chat = renderToStaticMarkup(createElement(MarkdownRenderer, { content: text }));
  expect(work).not.toContain("】【");
  expect(work).toContain("【标记】");
  expect(work).toContain('href="https://example.com/"');
  expect(work).toContain("rounded-lg");
  expect(chat).toContain("】【");
});

it("冻结的继承文件卡保留统计与前三项，且无撤销入口", function frozenEdited() {
  const files = Array.from({ length: 4 }, function file(_, index) { return { filePath: "file-" + index, diffText: "diff", added: 2, removed: 1 }; });
  const html = renderToStaticMarkup(createElement(WorkEditedCard, { frozenEdits: files }));
  expect(html).toContain("Edited 4 个文件");
  expect(html).toContain("+8");
  expect(html).toContain("−4");
  expect(html).toContain("展开其余 1 个文件");
  expect(html).not.toContain("file-3");
  expect(html).not.toContain("撤销");
});
