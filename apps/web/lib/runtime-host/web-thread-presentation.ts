/** 从持久协作记录和真实 Turn 重建 Web Work 的消息与创建汇总。 */
import { createHash } from "node:crypto";
import { redactPresentationText } from "@autopilot-agent/presentation";
import type { AgentEventEnvelope, RuntimePorts } from "@autopilot-agent/core";
import type { SessionMessage } from "../session-store";
import type { WebCreatedThread } from "./web-ui-dto";

/** 只以成功调用的幂等键关联已提交创建；工具正文及未提交记录都不能生成入口。 */
export async function readWebCreatedThreads(
  ports: RuntimePorts,
  scope: { workspaceId: string; projectId: string },
  sessionId: string,
  events: readonly AgentEventEnvelope[],
): Promise<Map<string, WebCreatedThread[]>> {
  const requests = new Map<string, Set<string>>();
  const rows = new Map<string, WebCreatedThread[]>();
  for (const { sessionId: source, turnId, event } of events) {
    if (source !== sessionId || event.type !== "tool_result" || event.toolName !== "create_thread" || event.result.status !== "success") continue;
    const ids = requests.get(turnId) ?? new Set<string>();
    ids.add(createHash("sha256").update(JSON.stringify([event.toolName, event.callId])).digest("hex"));
    requests.set(turnId, ids);
  }
  if (!requests.size) return rows;
  const seen = new Set<string>();
  for (const groupId of await ports.threadStore.listGroups()) {
    const control = await ports.threadStore.readControl(groupId);
    if (control?.group.workspaceId !== scope.workspaceId || control.group.projectId !== scope.projectId) continue;
    for (const intent of control.creates) {
      const actor = intent.from;
      if (intent.status !== "created" || actor.kind !== "thread" || actor.threadId !== sessionId || intent.parentThreadId !== sessionId || !requests.get(actor.turnId)?.has(intent.requestId) || seen.has(intent.threadId)) continue;
      if (!control.members.some(function member(item) { return item.threadId === intent.threadId && item.parentThreadId === sessionId; })) continue;
      const child = await ports.sessionStore.get(intent.threadId);
      const source = child?.creationSource;
      const creationId = createHash("sha256").update(JSON.stringify([groupId, intent.actorKey, intent.requestId])).digest("hex");
      if (child?.productMode !== "work" || child.projectId !== scope.projectId || child.forkSource || child.collaborationCreationId !== creationId || source?.actor.kind !== "thread" || source.actor.threadId !== sessionId || source.actor.turnId !== actor.turnId || source.requestId !== intent.requestId) continue;
      const lastReply = child.presentation?.messages.findLast(function reply(message) { return message.role === "assistant" && message.content.trim(); });
      const title = redactPresentationText(child.title ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || "协作会话";
      const summary = lastReply ? redactPresentationText(lastReply.content).replace(/\s+/g, " ").trim().slice(0, 140) : "已创建协作会话";
      const turnRows = rows.get(actor.turnId) ?? [];
      turnRows.push({ id: child.id, title, summary });
      rows.set(actor.turnId, turnRows);
      seen.add(child.id);
    }
  }
  return rows;
}

/** 用messageId覆盖同一缓存投影并绑定真实Turn；预留身份必须已经存在于目标Session。 */
export async function restoreWebThreadPrompts(ports: RuntimePorts, sessionId: string, messages: SessionMessage[]): Promise<SessionMessage[]> {
  const session = await ports.sessionStore.get(sessionId);
  if (!session) return messages;
  const projected = new Map<string, SessionMessage>();
  for (const groupId of await ports.threadStore.listGroups()) {
    const control = await ports.threadStore.readControl(groupId);
    if (!control || control.group.projectId !== session.projectId || !control.members.some(function target(member) { return member.threadId === sessionId; })) continue;
    for (const delivery of control.deliveries) {
      if (delivery.threadId !== sessionId || delivery.mode !== "run") continue;
      const turnId = delivery.turnId ?? delivery.reservedTurnId;
      if (!turnId) continue;
      const turn = await ports.turnStore.get(turnId);
      if (!turn || turn.sessionId !== sessionId) continue;
      const message = await ports.threadStore.readMessage(groupId, sessionId, delivery.deliverySeq);
      if (!message || message.messageId !== delivery.messageId || message.mode !== "run") continue;
      const clientRecordId = `thread:${message.messageId}`;
      projected.set(clientRecordId, {
        type: "message", id: clientRecordId, clientRecordId, role: "user", turnId,
        content: message.handoffDisplay ? `# Handoff：${message.handoffDisplay.title}\n\n${message.handoffDisplay.instruction}` : message.content,
        ...(message.from.kind === "thread" ? { origin: { kind: "thread", threadId: message.from.threadId } } : {}),
        ...(message.handoffDisplay ? { handoffDisplay: message.handoffDisplay } : {}),
        createdAt: turn.startedAt,
      });
    }
  }
  const restored = new Set<string>();
  const result = messages.flatMap(function restore(message) {
    const replacement = message.clientRecordId ? projected.get(message.clientRecordId) : undefined;
    if (!replacement) return [message];
    if (restored.has(message.clientRecordId!)) return [];
    restored.add(message.clientRecordId!);
    return [{ ...replacement, id: message.id }];
  });
  return [...result, ...[...projected.entries()].filter(function missing([id]) { return !restored.has(id); }).map(function prompt([, message]) { return message; })].sort(function chronological(left, right) {
    return left.createdAt - right.createdAt || Number(right.role === "user") - Number(left.role === "user");
  });
}
