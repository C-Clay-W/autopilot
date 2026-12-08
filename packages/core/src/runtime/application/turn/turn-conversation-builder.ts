/**
 * runtime/application/turn/turn-conversation-builder.ts — Turn 会话上下文构建
 *
 * 负责首轮输入、Trust 后上下文刷新、跨宿主 canonical 会话重建和 usage anchor 继承；
 * 不创建 Turn、不读写 lease，也不执行模型或工具。
 */

import type { AgentCheckpoint, RunConfig, StartTurnInput } from "../../protocol";
import { AgentRuntimeError as RuntimeError, migrateAgentMessages, validateAgentMessages } from "../../protocol";
import { createAgentTextMessage, getAgentMessageText, getAgentToolCalls, scanAgentToolPairing, type AgentMessage } from "../../../internal/types/agent-message";
import type { TodoItem } from "../../domain";
import type { Turn } from "../../domain";
import type { RuntimePorts } from "../../ports";
import { closeInterruptedToolCalls } from "./turn-recovery-service";

/** Turn 会话构建器公开的内部职责。 */
export interface TurnConversationBuilder {
  buildInitialMessages(input: StartTurnInput): AgentMessage[];
  refreshContext(capabilities: RunConfig, content: string | undefined): Promise<void>;
  getConversationBaselineTurn(sessionId: string): Promise<Turn | undefined>;
  buildCanonicalSessionMessages(baseline: Turn | undefined, initial: AgentMessage[]): Promise<AgentMessage[]>;
  inheritPreviousUsageAnchor(sessionId: string, baseline: Turn | undefined, canonical: AgentMessage[], initial: AgentMessage[]): Promise<AgentCheckpoint["usageAnchor"]>;
  injectTodoSnapshot(sessionId: string, todoChainId: string, messages: AgentMessage[]): Promise<AgentMessage[]>;
}

/** 创建只处理 canonical conversation 的构建器。 */
export function createTurnConversationBuilder(ports: RuntimePorts): TurnConversationBuilder {
  /** 从 start 输入构造首轮消息，拒绝空输入。 */
  function buildInitialMessages(input: StartTurnInput): AgentMessage[] {
    if (input.messages && input.messages.length > 0) return input.messages;
    if (input.content) return [createAgentTextMessage("user", input.content)];
    throw new RuntimeError("RUNTIME_ERROR", "StartTurnInput 必须提供 content 或 messages");
  }

  /** 在新 Turn 开始时刷新可选的 instructions/Memory 快照，失败时保留 bootstrap 快照。 */
  async function refreshContext(capabilities: RunConfig, content: string | undefined): Promise<void> {
    if (!capabilities.contextLoader || !content) return;
    try {
      capabilities.context = await capabilities.contextLoader(content);
    } catch {
      // Context 是辅助能力；失败不阻止基础会话。
    }
  }

  /**
   * 查找最近一个可安全重建的会话基线 Turn（H1）：
   * 已完成、失败与中断轮都属于可延续的会话事实，不能只为 status=completed 跳过原任务；
   * 保留身份一致且可重建的消息；中断轮的未闭合调用作为未知结果，不改写 durable 数据。
   */
  async function getConversationBaselineTurn(sessionId: string): Promise<Turn | undefined> {
    const candidates = (await ports.turnStore.list(sessionId))
      .filter((turn) => CONVERSATION_BASELINE_STATUSES.has(turn.status))
      .sort((left, right) => right.startedAt - left.startedAt);
    // 同毫秒的完成轮使用 transcript 的实际追加顺序，保证普通续聊与分叉种子的下一轮一致。
    if(candidates.length>1 && candidates[0].startedAt===candidates[1].startedAt){
      const order=new Map<string,number>();
      for(const envelope of await ports.transcriptStore.getEvents(sessionId))if(!order.has(envelope.turnId))order.set(envelope.turnId,order.size);
      candidates.sort(function recent(a,b){return b.startedAt-a.startedAt || (order.get(b.id)??-1)-(order.get(a.id)??-1);});
    }
    for (const turn of candidates) {
      const checkpoint = await ports.checkpointStore.getByTurn(sessionId, turn.id);
      if (!checkpoint || checkpoint.turnId !== turn.id) continue;
      if (readBaselineMessages(checkpoint)) return turn;
    }
    return undefined;
  }

  /** 重建不含 provider 私有状态的跨宿主 canonical conversation。 */
  async function buildCanonicalSessionMessages(baseline: Turn | undefined, initial: AgentMessage[]): Promise<AgentMessage[]> {
    if (!baseline) return initial;
    const checkpoint = await ports.checkpointStore.getByTurn(baseline.sessionId, baseline.id);
    if (!checkpoint || checkpoint.turnId !== baseline.id) return initial;
    const systemMessages = initial.filter((message) => message.role === "system");
    const remainingMessages = initial.filter((message) => message.role !== "system");
    const messages = readBaselineMessages(checkpoint);
    if (!messages) throw new RuntimeError("CANONICAL_MESSAGE_INVALID", "历史会话消息无法安全重建");
    return [...systemMessages, ...normalizeConversationMessages(messages), ...remainingMessages];
  }

  /** 在消息完整重建时继承上一 Turn 的私有 usage anchor，否则安全回退估算。 */
  async function inheritPreviousUsageAnchor(
    sessionId: string,
    baseline: Turn | undefined,
    canonical: AgentMessage[],
    initial: AgentMessage[],
  ): Promise<AgentCheckpoint["usageAnchor"]> {
    if (!baseline) return undefined;
    const previous = await ports.checkpointStore.getLatest(sessionId);
    if (!previous || previous.turnId !== baseline.id || !previous.usageAnchor) return undefined;
    const previousConversationCount = (previous.messages ?? []).filter((message) => message.role !== "system").length;
    const inheritedConversationCount = canonical.filter((message) => message.role !== "system").length
      - initial.filter((message) => message.role !== "system").length;
    if (inheritedConversationCount !== previousConversationCount) return undefined;
    if (previous.usageAnchor.messageCount !== previous.messages.length) return undefined;
    return previous.usageAnchor;
  }

  /** 从指定任务链的安全 todo_updated 事件重建最近快照；旧事件仅兼容其所属 Turn。 */
  async function getLatestTodoSnapshot(sessionId: string, todoChainId: string): Promise<TodoItem[] | undefined> {
    const events = await ports.transcriptStore.getEvents(sessionId);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const envelope = events[index];
      const event = envelope.event;
      if (event.type === "todo_updated" && (event.todoChainId === todoChainId || (!event.todoChainId && envelope.turnId === todoChainId))) return event.todos;
    }
    return undefined;
  }

  /** claimed queue 连续启动时在消息末尾注入同一任务链快照；普通新 Turn 不调用。 */
  async function injectTodoSnapshot(sessionId: string, todoChainId: string, messages: AgentMessage[]): Promise<AgentMessage[]> {
    const todos = await getLatestTodoSnapshot(sessionId, todoChainId);
    if (!todos || todos.length === 0) return messages;
    const lines = todos.map(function formatTodo(todo, index) {
      return `${index + 1}. [${todo.status}] ${todo.content}${todo.status === "in_progress" ? ` —— ${todo.activeForm}` : ""}`;
    });
    return [...messages, createAgentTextMessage("system", `【Todo 快照】上一任务链最近待办（来自本 Session durable 事件）：\n${lines.join("\n")}\n若新任务与上一任务链连续，请在此基础上用 todo_write 整表替换更新；若是独立任务，请直接用全新列表整表替换。`)];
  }

  return { buildInitialMessages, refreshContext, getConversationBaselineTurn, buildCanonicalSessionMessages, inheritPreviousUsageAnchor, injectTodoSnapshot };
}

/** 可作为新 Turn 会话基线的终态：完成、失败与中断都保留原请求与已确认操作（H1）。 */
const CONVERSATION_BASELINE_STATUSES: ReadonlySet<Turn["status"]> = new Set(["completed", "failed", "interrupted"]);

/** 中断的工具批次可能只写入了部分结果；在新 Turn 的历史中安全闭合尾部。 */
function readBaselineMessages(checkpoint: AgentCheckpoint): AgentMessage[] | undefined {
  const migrated = migrateAgentMessages({ messageSchemaVersion: checkpoint.messageSchemaVersion, messages: checkpoint.messages, allowPending: true });
  if (!migrated.ok) return undefined;
  const { messages, pendingCallIds } = scanAgentToolPairing(migrated.messages);
  if (!pendingCallIds.length) return messages;
  if (!["interrupted", "interrupted_recoverable"].includes(checkpoint.status)) return undefined;
  const calls = messages.flatMap(getAgentToolCalls).filter(function pending(call) { return pendingCallIds.includes(call.id); });
  return closeInterruptedToolCalls(messages, calls);
}

/** 只保留已通过 V2 配对校验的历史；新 V2 损坏不得静默丢弃。 */
function normalizeConversationMessages(messages: AgentMessage[]): AgentMessage[] {
  return validateAgentMessages(messages)
    .filter(function dropPreviousTodoReminder(message) {
      return message.role !== "system" || !getAgentMessageText(message).startsWith("【Todo 快照】");
    })
;
}
