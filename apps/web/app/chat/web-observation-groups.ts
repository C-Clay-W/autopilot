/** Web连续工具活动投影，使用首调用稳定身份并保留共享安全时间线。 */
import type { TimelineItem, ToolCallItem } from "@autopilot-agent/presentation";

export interface WebToolActivity {
  id: string;
  kind: "web_tool_activity";
  turnId: string;
  toolCallIds: string[];
  steps?: (ToolCallItem | Extract<TimelineItem,{kind:"thinking"}>)[];
}
export type WebTimelineItem = TimelineItem | WebToolActivity;

export const UNKNOWN_WORK_FILE_FAILURE = "文件访问失败，具体原因未记录";

/** 两端只采用 Core 公开的固定原因，旧展示缺少可确定的原因时如实提示。 */
export function workFileFailureReason(item: ToolCallItem): string | undefined {
  if (item.state !== "failed" || item.errorCode !== "FILE_NOT_READ") return;
  switch (item.resultSummary) {
    case "文件不存在":
    case "需先读取目标文件的待改范围":
    case "目标不是普通文件":
      return item.resultSummary;
  }
}

/** 同一步的相邻失败可合组。同一码复用时还须确认安全原因相同。 */
export function sameWorkToolFailure(previous: ToolCallItem | undefined, item: ToolCallItem): boolean {
  return item.state === "failed" && previous?.state === "failed" && !!item.stepId && !!item.errorCode &&
    previous.turnId === item.turnId && previous.stepId === item.stepId && previous.toolName === item.toolName && previous.errorCode === item.errorCode &&
    (item.errorCode !== "FILE_NOT_READ" || (workFileFailureReason(item) !== undefined && workFileFailureReason(previous) === workFileFailureReason(item)));
}

/** 普通工具合并为单段，审批和失败保持原时间位置，真实正文与输入截断区段。 */
export function groupWebObservations(items: TimelineItem[], tools: ToolCallItem[] = [], includeThinking = false): WebTimelineItem[] {
  const result: WebTimelineItem[] = [];
  const byId = new Map(tools.map(function entry(tool) { return [`${tool.turnId}:${tool.callId}`, tool]; }));
  let activity: WebToolActivity | undefined;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (includeThinking && item.kind === "thinking") {
      if (!activity || activity.turnId !== item.turnId) {
        activity = {id:"activity:"+item.id,kind:"web_tool_activity",turnId:item.turnId,toolCallIds:[],steps:[]};
        result.push(activity);
      }
      activity.steps?.push(item);
      continue;
    }
    if (item.kind === "thinking" && item.summary === "正在思考" && (activity || items[index + 1]?.kind === "tool_call" || items[index + 1]?.kind === "tool_group")) continue;
    let calls: ToolCallItem[] = [];
    if (item.kind === "tool_call") calls = [item];
    if (item.kind === "tool_group") {
      calls = item.toolCallIds.map(function find(id) {
        return byId.get(`${item.turnId}:${id}`);
      }).filter(function present(tool): tool is ToolCallItem { return Boolean(tool); });
    }
    if (calls.length && calls.every(function ordinary(call) { return call.state === "running" || call.state === "completed"; })) {
      if (!activity || activity.turnId !== calls[0].turnId) {
        activity = { id: `activity:${calls[0].turnId}:${calls[0].callId}`, kind: "web_tool_activity", turnId: calls[0].turnId, toolCallIds: [], ...(includeThinking ? {steps:[]} : {}) };
        result.push(activity);
      }
      activity.steps?.push(...calls);
      activity.toolCallIds.push(...calls.map(function id(call) { return call.callId; }));
    } else {
      activity = undefined;
      result.push(item);
    }
  }
  return result;
}
