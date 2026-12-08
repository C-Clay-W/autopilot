// 同一份固定安全事件供样例 Worker 回放和 Web 基线预期对照；不读取真实文件或会话。
import type { AgentEvent, AgentEventEnvelope, ToolDisplayFacts } from "@autopilot-agent/core";
import type { WorkTarget } from "../../src/shared/work/work-plugin-contract";

export const webBaseline = "6d532414";
export const sampleTarget: WorkTarget = { apiVersion: 1, workspaceId: "sample-workspace-a", sessionId: "sample-session-a", turnId: "sample-turn-a" };
export const samplePrompt = "请读取示例说明，并告诉我这是什么样例。";
const turnId = sampleTarget.turnId;
const stepId = "sample-step-1";
const callId = "sample-read-1";
const display: ToolDisplayFacts = {
  titleKey: "tool.read_file", target: "sample/README.md", summary: "已读取 3 行",
  detail: { kind: "read_file", path: "sample/README.md", startLine: 1, endLine: 3, totalLines: 3, returnedLines: 3, truncated: false },
};
const events: AgentEvent[] = [
  { type: "turn_started", turnId, stepCount: 0 },
  { type: "answer_delta", turnId, stepId, delta: "我先读取示例说明。" },
  { type: "answer_reset", turnId, stepId },
  { type: "tool_started", turnId, stepId, callId, toolName: "read_file", summary: "读取示例说明" },
  { type: "tool_result", turnId, stepId, callId, toolName: "read_file", retryCount: 0, summary: "已读取 3 行", result: { status: "success", callId, toolName: "read_file", output: {}, meta: { durationMs: 1000, inputHash: "sample-only" }, display } },
  { type: "answer_delta", turnId, stepId: "sample-step-2", delta: "这是 Desktop Work 插件回放样例。" },
  { type: "answer_delta", turnId, stepId: "sample-step-2", delta: "\n本轮展示消息正文和一次工具调用结果，没有调用模型或读取文件。" },
  { type: "turn_completed", turnId, checkpoint: { turnId, status: "completed", stepCount: 2, messages: [], completedCallIds: [] } },
];
/** 为固定事件分配稳定身份与时间，Desktop 和 Web 参考使用完全相同的输入。 */
export const replayEvents: AgentEventEnvelope[] = events.map(function envelope(event, index) {
  return { sessionId: sampleTarget.sessionId, turnId, seq: index + 1, timestamp: new Date(Date.UTC(2026, 10, 25, 0, 0, index)).toISOString(), event };
});
