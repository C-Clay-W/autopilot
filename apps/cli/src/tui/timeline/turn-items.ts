/** 合并既有 Presentation 与宿主输入位置，并读取每轮最后一次安全 Todo。 */
import { capturePresentationInputPosition, reducePresentationInput, selectTurnTimeline, type AgentPresentationState, type TimelineItem, type TodoSnapshotItem } from "@autopilot-agent/presentation";
import type { CliTuiInputPosition, CliTuiTimelineEvent } from "../types.js";

export type TuiHostInput = Extract<CliTuiTimelineEvent, { type: "tui_input_consumed" }>;
type ModelRecovery = Extract<CliTuiTimelineEvent, {type:"model_recovery"}>;

/** 连接与超时使用面向用户的重连文案，其他模型恢复保留原原因。 */
export function formatTuiModelRecovery(event:ModelRecovery){
  const count=`${event.attempt}/${event.maxAttempts}`;
  return isTuiConnectionRetry(event)?`Reconnecting ${count}`:`Recovering · ${event.reason} (${count})`;
}

/** 只有连接类故障替换泛化的思考提示。 */
export function isTuiConnectionRetry(event:ModelRecovery){
  return event.reason==="PROVIDER_CONNECTION" || event.reason==="PROVIDER_TIMEOUT";
}

/** 把同一段连续重试归到第一次失败的行，真实输出或新回合结束该段。 */
export function getTuiConnectionRetries(events:CliTuiTimelineEvent[]){
  const steps=new Map<string,string>();
  let anchor:string|undefined;
  for(const event of events){
    if(event.type==="model_recovery" && event.stepId && isTuiConnectionRetry(event)){
      if(event.attempt===1 || !anchor)anchor=event.stepId;
      steps.set(anchor,formatTuiModelRecovery(event));
      if(event.stepId!==anchor)steps.set(event.stepId,"");
    }else if(event.type==="reasoning_summary" && event.summary==="正在思考"){
      if(anchor && event.stepId && event.stepId!==anchor)steps.set(event.stepId,"");
    }else if(event.type==="answer_delta" || event.type==="tool_started" || event.type==="turn_started" || event.type==="reasoning_summary" || event.type==="model_recovery" || event.type==="status"){
      anchor=undefined;
    }
  }
  return steps;
}

/** 保存当前可见事实的稳定边界，连续回答以字符位置保留输入前后的正文。 */
export function captureTuiInputPosition(turnId: string | undefined, events: CliTuiTimelineEvent[], presentation?: AgentPresentationState): CliTuiInputPosition {
  const items = presentation && turnId ? capturePresentationInputPosition(presentation, turnId).items : [];
  const answer = presentation?.items.find(function active(item) { return item.kind === "assistant_answer" && item.turnId === turnId && item.channel === "final"; });
  const processCount = items.filter(function archived(item) { return item.id.startsWith("process:" + turnId + ":"); }).length;
  return { turnId, eventCount: events.filter(function publicEvent(event) { return event.type !== "tui_input_consumed"; }).length, items,
    ...(answer?.kind === "assistant_answer" ? { activeAnswer: { stepId: answer.stepId, processId: "process:" + turnId + ":" + processCount } } : {}) };
}

/** 只采用该轮自身的最后一次 todo_updated；显式空列表保持清空语义。 */
export function getTuiTurnTodo(events: CliTuiTimelineEvent[], turnId: string): TodoSnapshotItem | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "todo_updated" && event.turnId === turnId) return { id: `todo:${turnId}`, kind: "todo", turnId, todos: event.todos, counts: event.counts };
  }
  return undefined;
}

/** 按提交边界切分共享节点，再复用 selector 分组；宿主正文不会被后来的分组或回答吞到前面。 */
export function getTuiTurnItems(presentation: AgentPresentationState, turnId: string, events: CliTuiTimelineEvent[]): Array<TimelineItem | TuiHostInput> {
  const inputs = events.filter(function host(event): event is TuiHostInput { return event.type === "tui_input_consumed"; });
  let state = presentation;
  // 已结束的过程回答不会再增长：整段右边界锚定原节点，避免后续 steer 重命名并重放它。
  const answers = new Map(presentation.items.flatMap(function indexAnswer(item) {
    return item.kind === "assistant_answer" && item.turnId === turnId ? [[item.id, item] as const] : [];
  }));
  for (const input of inputs) {
    const captured = input.position?.activeAnswer;
    const finalId = "answer:" + turnId;
    const position = input.position && { ...input.position, items: input.position.items.flatMap(function anchor(item) {
      let id = item.id;
      if (id === finalId && captured) {
        // final 槽位可以被下一次采样复用；只把原字符位置交给提交时的那一段回答。
        if (answers.get(captured.processId)?.stepId === captured.stepId) id = captured.processId;
        else if (answers.get(finalId)?.stepId !== captured.stepId) return [];
      }
      const answer = answers.get(id);
      return [answer?.channel === "process" && item.answerLength === answer.content.length ? { id } : { ...item, id }];
    }) };
    state = reducePresentationInput(state, { kind: "host_event", event: { kind: "input", input: { turnId: input.turnId, inputId: input.inputId, delivery: input.delivery, content: input.content, position: position ?? { items: [] }, cancelled: input.cancelled, state: input.consumed === false ? "queued" : "consumed" } } });
  }
  const todo = getTuiTurnTodo(events, turnId);
  // CLI 只采用本轮 events；不把恢复或 Session latest 误当作本轮更新。
  state = { ...state, todosByTurn: { ...state.todosByTurn, [turnId]: todo ?? { id: `todo:${turnId}`, kind: "todo", turnId, todos: [], counts: { completed: 0, pending: 0, inProgress: 0 } } } };
  const inputById = new Map(inputs.map(function pair(input) { return [input.inputId, input]; }));
  const retries=getTuiConnectionRetries(events);
  const timeline:Array<TimelineItem|TuiHostInput>=[];
  for(const item of selectTurnTimeline(state,turnId)){
    const retry=item.kind==="thinking" && item.summary==="正在思考"?retries.get(item.stepId):undefined;
    if(retry==="")continue;
    if(retry && item.kind==="thinking")timeline.push({...item,summary:retry});
    else timeline.push(item.kind==="input_notice"?inputById.get(item.inputId)??item:item);
  }
  return timeline;
}
