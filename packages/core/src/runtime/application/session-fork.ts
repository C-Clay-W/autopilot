/** 普通 Work 会话的回复分叉：按完成事件裁切公开历史与模型边界，最后发布目录。 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getAgentMessageText, validateAgentMessages, type AgentMessage } from "../../internal/types/agent-message";
import type { Session, SessionPresentationMessage as Row } from "../domain";
import type { RuntimePorts } from "../ports";
import type { ForkAnchor } from "../ports/session-fork-store";
import { AgentRuntimeError as RuntimeError } from "../protocol";
import { assertWorkHistoryWritable } from "./turn/work-history-boundary";
export interface ForkInput {
    sourceSessionId: string;
    atTurnId?: string;
    requestId: string;
}
export interface ForkReceipt {
    sessionId: string;
    sourceSessionId: string;
    atTurnId: string;
    title: string;
}
export interface ForkPageQuery {
    sessionId: string;
    cursor?: number;
    limit?: number;
}
/** 为同一操作分配稳定的 UUID，子会话内的历史身份也按归属独立派生。 */
function scopedId(...parts: string[]): string {
    const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    return [hash.slice(0, 8), hash.slice(8, 12), "8" + hash.slice(13, 16), "8" + hash.slice(17, 20), hash.slice(20, 32)].join("-");
}
/** 逐段应用前缀长度及新增消息，遇到压缩分界时替换旧前缀。 */
export function forkMessages(anchors: ForkAnchor[]): AgentMessage[] {
    let messages: AgentMessage[] = [];
    for (const anchor of anchors) {
        if (!Number.isSafeInteger(anchor.prefix) || anchor.prefix < 0 || anchor.prefix > messages.length)
            throw new RuntimeError("CANONICAL_MESSAGE_INVALID", "分支消息边界已损坏");
        messages = [...messages.slice(0, anchor.prefix), ...anchor.suffix];
    }
    return validateAgentMessages(messages);
}
/** 仅传递跨会话可重放的规范内容与压缩摘要。 */
function portableMessages(messages: AgentMessage[]): AgentMessage[] {
    return validateAgentMessages(validateAgentMessages(messages).flatMap(function portable(message) {
        if (message.role === "system" && !getAgentMessageText(message).startsWith("已压缩历史摘要（"))
            return [];
        const content = message.content.filter(function publicBlock(block) { return block.type !== "reasoning"; });
        return content.length ? [{ role: message.role, content }] : [];
    }));
}
/** 缺失私有快照时禁止把分支当作空会话继续。 */
export async function readSeed(ports: RuntimePorts, session: Session) {
    if (!session.forkSource)
        return null;
    const seed = await ports.sessionForkStore?.read(session.id);
    if (!seed || seed.version !== 1 || seed.sourceSessionId !== session.forkSource.sessionId || seed.sourceTurnId !== session.forkSource.turnId || !seed.anchors.length || seed.anchors.at(-1)?.turnId !== seed.atTurnId || seed.anchors.at(-1)?.historyEnd !== seed.history.length)
        throw new RuntimeError("CANONICAL_MESSAGE_INVALID", "分支历史无法还原");
    return seed;
}
/** 校验普通持久 Work 归属后才读取投影或资源。 */
async function scopedSession(ports: RuntimePorts, id: string) {
    const session = await ports.sessionStore.get(id);
    if (!session)
        throw new RuntimeError("SESSION_NOT_FOUND", "会话不存在");
    if (session.productMode !== "work" || !session.projectId || session.managedExecution || session.persistenceMode === "ephemeral")
        throw new RuntimeError("SESSION_MODE_MISMATCH", "仅支持普通持久 Work 会话");
    const project = await ports.projectStore.get(session.projectId);
    if (!project || project.workspaceRoot !== await ports.workspaceAdapter.resolveWorkspaceRoot())
        throw new RuntimeError("SESSION_NOT_FOUND", "会话不属于当前工作区");
    return session;
}
/** 只读宿主在当前工作区校验归属、版本和锚点，一次读取完整继承快照。 */
export async function readScopedForkSnapshot(ports: RuntimePorts, sessionId: string) {
    return readSeed(ports, await scopedSession(ports, sessionId));
}
/** 新建分叉和资格查询另行验证历史可以续写。 */
async function sourceFor(ports: RuntimePorts, id: string) {
    const session = await scopedSession(ports, id);
    await assertWorkHistoryWritable(ports, session);
    return session;
}
/** 扫描一次真实事件顺序；绑定用户投影、已消费输入和精确完成 checkpoint。 */
async function historyFor(ports: RuntimePorts, session: Session, until?: string) {
    const inherited = await readSeed(ports, session);
    const history = inherited?.history.slice() ?? [];
    const attachmentIds = new Map<string, string[]>();
    const anchors = inherited?.anchors.slice() ?? [];
    if (until && anchors.some(function matches(a) { return a.turnId === until; }))
        return { history, anchors, attachmentIds };
    const boundaries = await ports.checkpointStore.readForkBoundaries?.(session.id);
    if (!boundaries)
        throw new RuntimeError("NOT_IMPLEMENTED", "当前存储不支持分叉");
    const turns = new Map((await ports.turnStore.list(session.id)).map(function pair(t) { return [t.id, t]; }));
    const inbox = new Map((await ports.inputInbox.list({ sessionId: session.id })).map(function pair(i) { return [i.inputId, i]; }));
    const projections = session.presentation?.messages ?? [];
    const prompts = new Map<string, Row>();
    const replies = new Map<string, Row>();
    const legacy = new Map<string, Row | null>();
    for (const row of projections) {
        if (row.turnId && row.role === "user" && !prompts.has(row.turnId))
            prompts.set(row.turnId, row);
        if (row.turnId && row.role === "assistant")
            replies.set(row.turnId, row);
        if (!row.turnId && row.role === "user")
            legacy.set(row.content, legacy.has(row.content) ? null : row);
    }
    const shownPrompts = new Set<string>();
    const started = new Set<string>();
    const events = await ports.transcriptStore.getEvents(session.id);
    let previous = forkMessages(anchors);
    const answers = new Map<string, string>();
    const diffs=new Map<string,NonNullable<Row["editDiffs"]>>();
    const steps = new Map<string, NonNullable<Row["processSteps"]>>();
    for (const envelope of events) {
        const { event, turnId, seq } = envelope;
        const turn = turns.get(turnId);
        if (!turn || envelope.sessionId !== session.id)
            throw new RuntimeError("CANONICAL_MESSAGE_INVALID", "历史回合归属无效");
        if (!started.has(turnId)) {
            started.add(turnId);
            const prompt = prompts.get(turnId);
            const initial = boundaries.get(turnId)?.initial?.messages.at(-1);
            const old = initial?.role === "user" ? legacy.get(getAgentMessageText(initial)) : undefined;
            const row = prompt ?? old ?? (turn.displayPrompt ? { id: "prompt:" + turnId, role: "user" as const, turnId, content: turn.displayPrompt, createdAt: turn.startedAt, attachments: undefined, skillMentions: undefined } : undefined);
            if (row) {
                shownPrompts.add(turnId);
                const imageIds = initial?.role === "user" ? initial.content.flatMap(function ref(b) { return b.type === "image-ref" ? [b.id] : []; }) : [];
                if (imageIds.length)
                    attachmentIds.set(row.id, imageIds);
            }
            if (row)
                history.push({ id: row.id, role: "user", turnId, content: row.content, attachments: row.attachments, skillMentions: row.skillMentions, createdAt: row.createdAt });
        }
        if (event.type === "input_consumed") {
            const item = inbox.get(event.inputId);
            if (item?.turnId === turnId && item.status === "consumed")
                attachmentIds.set("input:" + item.inputId, item.attachments.map(function ref(a) { return a.id; }));
            if (item?.turnId === turnId && item.status === "consumed")
                history.push({ id: "input:" + item.inputId, role: "user", turnId, content: item.displayContent ?? item.content, createdAt: Date.parse(item.createdAt) });
        }
        if (event.type === "question_answered" || event.type === "approval_required") {
            const list = steps.get(turnId) ?? [];
            if (event.type === "question_answered") {
                const record = await ports.userQuestionStore.getRequest({ sessionId: session.id, turnId, requestId: event.requestId });
                for (const answer of record?.answer?.answers ?? [])
                    list.push({ stage: "question", message: [record?.request.questions.find(q => q.id === answer.id)?.question, ...answer.selected, answer.custom].filter(Boolean).join(" · ") });
            }
            else
                list.push({ stage: "approval", message: "审批 · " + event.toolName });
            steps.set(turnId, list);
        }
        if (event.type === "tool_result") {
            const list = steps.get(turnId) ?? [];
            const display=event.result.display;
            list.push({ stage: "tool", message: display?.summary ?? event.toolName });
            if(display?.diff?.text){const files=diffs.get(turnId)??[];files.push({callId:event.callId,filePath:display.target??"",diff:display.diff.text,replacements:0});diffs.set(turnId,files);}
            steps.set(turnId, list);
        }
        if(event.type==="answer_reset" || event.type==="answer_discard"){
            const text=answers.get(turnId);
            if(text && event.type==="answer_reset"){const list=steps.get(turnId)??[];list.push({stage:"answer",message:text});steps.set(turnId,list);}
            answers.delete(turnId);
        }
        if (event.type === "answer_delta")
            answers.set(turnId, (answers.get(turnId) ?? "") + event.delta);
        if (event.type === "turn_failed" || event.type === "turn_interrupted" || event.type === "turn_limit_reached") {
            history.push({ id: "answer:" + turnId, role: "assistant", turnId, content: answers.get(turnId) || "本轮未完成", createdAt: turn.completedAt ?? turn.startedAt });
        }
        if (event.type !== "turn_completed")
            continue;
        const checkpoint = boundaries.get(turnId)?.completed;
        if (!checkpoint || checkpoint.lease?.safeBoundarySeq !== seq || turn.status !== "completed")
            continue;
        let messages:AgentMessage[];
        try {
            messages=portableMessages(checkpoint.messages);
        } catch {
            if (turnId===until) throw new RuntimeError("CANONICAL_MESSAGE_INVALID","所选回复的模型消息或工具配对已损坏");
            const saved=replies.get(turnId);
            if(saved)history.push({id:saved.id,role:"assistant",turnId,content:saved.content,createdAt:saved.createdAt});
            continue;
        }
        const last = messages.at(-1);
        const answer = last?.role === "assistant" ? getAgentMessageText(last) : "";
        if (!answer.trim() || !shownPrompts.has(turnId))
            continue;
        const projected = replies.get(turnId);
        history.push({ id: projected?.id ?? "answer:" + turnId, role: "assistant", turnId, content: answer, processSteps: projected?.processSteps?.length ? [...projected.processSteps, ...(steps.get(turnId) ?? []).filter(step => step.stage === "question")] : steps.get(turnId), editDiffs: projected?.editDiffs??diffs.get(turnId), turnSegments: projected?.turnSegments, createdAt: turn.completedAt ?? turn.startedAt });
        let prefix = 0;
        while (prefix < previous.length && prefix < messages.length && isDeepStrictEqual(previous[prefix], messages[prefix]))
            prefix++;
        const effort = turn.frozenProviderConfig?.effectiveReasoning?.effort ?? turn.frozenProviderConfig?.sampleOptions?.reasoningEffort ?? turn.frozenRunConfig.reasoningProfile?.effort;
        anchors.push({ turnId, historyEnd: history.length, prefix, suffix: messages.slice(prefix), defaults: { modelRef: turn.frozenRunConfig.modelRef, reasoningProfile: effort ? { effort } : undefined } });
        previous = messages;
        if (turnId === until)
            break;
    }
    return { history, anchors, attachmentIds };
}
/** 对公开历史分页，游标只在请求会话内有效。 */
function page<T>(items: T[], query: ForkPageQuery) {
    const cursor = query.cursor ?? 0, limit = query.limit ?? 50;
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new RuntimeError("INVALID_INPUT", "分页参数无效");
    return { items: items.slice(cursor, cursor + limit), nextCursor: cursor + limit < items.length ? cursor + limit : undefined };
}
/** 创建分叉及公开只读接口；操作意图在持久端以子 ID 标识。 */
export function createSessionForkService(ports: RuntimePorts) {
    return { fork, readForkHistory, listForkPoints, listAttachments };
    /** 列出当前会话归属的已提交附件。 */
    async function listAttachments(query: ForkPageQuery) {
        await sourceFor(ports, query.sessionId);
        return page(await ports.sessionImageStore?.list?.(query.sessionId) ?? [], query);
    }
    /** 查询子会话私有快照的展示段。 */
    async function readForkHistory(query: ForkPageQuery) {
        const seed = await readScopedForkSnapshot(ports, query.sessionId);
        const ends = new Set(seed?.anchors.map(function endpoint(a) { return a.historyEnd - 1; }));
        const result = page(seed?.history ?? [], query);
        return { ...result, items: result.items.map(function publicRow(row, index) { return { ...row, forkTurnId: ends.has((query.cursor ?? 0) + index) ? row.turnId : undefined }; }) };
    }
    /** 从最近合格回复起分页，选择界面只取得公开短摘。 */
    async function listForkPoints(query: ForkPageQuery) {
        const source = await sourceFor(ports, query.sessionId);
        const { history, anchors } = await historyFor(ports, source);
        const prompts = new Map<string, string>();
        for (const row of history)
            if (row.role === "user" && row.turnId && !prompts.has(row.turnId))
                prompts.set(row.turnId, row.content);
        return page(anchors.reverse().map(function point(a) { return { turnId: a.turnId, excerpt: [prompts.get(a.turnId)?.slice(0, 45), history[a.historyEnd - 1].content.slice(0, 55)].filter(Boolean).join(" → ") }; }), query);
    }
    /** 固定同一意图的切点、标题、文件清单，在数据齐全后发布 Session。 */
    async function fork(input: ForkInput): Promise<ForkReceipt> {
        if (typeof input?.requestId !== "string" || !/^[\w-]{1,128}$/.test(input.requestId) || typeof input.sourceSessionId !== "string" || !input.sourceSessionId || (input.atTurnId !== undefined && (typeof input.atTurnId !== "string" || !input.atTurnId)))
            throw new RuntimeError("INVALID_INPUT", "分叉参数无效");
        const sourceId = input.sourceSessionId;
        const id = scopedId("fork", sourceId, input.requestId);
        return ports.threadStore.withSessionLock(sourceId, async function freeze() {
            const source = await sourceFor(ports, sourceId);
            const store = ports.sessionForkStore;
            if (!store)
                throw new RuntimeError("NOT_IMPLEMENTED", "当前存储不支持分叉");
            let snapshot = await store.read(id);
            if (snapshot && snapshot.requestedTurnId !== input.atTurnId)
                throw new RuntimeError("TURN_FROZEN_MISMATCH", "同一分叉请求引用了不同回复");
            const existing = await ports.sessionStore.get(id);
            if (existing && (!snapshot || existing.forkSource?.sessionId !== sourceId))
                throw new RuntimeError("SESSION_MODE_MISMATCH", "分支身份冲突");
            if (!snapshot) {
                const { anchors, history, attachmentIds } = await historyFor(ports, source, input.atTurnId);
                const index = input.atTurnId ? anchors.findIndex(function own(a) { return a.turnId === input.atTurnId; }) : anchors.length - 1;
                const selected = anchors[index];
                if (!selected) {
                    if (input.atTurnId && !(await ports.turnStore.list(sourceId)).some(function own(t) { return t.id === input.atTurnId; }))
                        throw new RuntimeError("TURN_NOT_FOUND", "回复不属于当前会话");
                    throw new RuntimeError("TURN_NOT_RESUMABLE", "没有可还原的已完成回复");
                }
                const rawTitle = source.title?.replace(/[\x00-\x1f\x7f]/gu, " ").trim();
                const title = ("Fork：" + (rawTitle && rawTitle !== source.id && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(rawTitle) ? rawTitle : "新对话")).slice(0, 200).replace(/[\uD800-\uDBFF]$/u, "");
                const assets = await ports.sessionImageStore?.list?.(sourceId) ?? [];
                if (ports.sessionImageStore && (!ports.sessionImageStore.list || !ports.sessionImageStore.copyFrozen))
                    throw new RuntimeError("NOT_IMPLEMENTED", "当前存储无法冻结附件");
                const members = new Map(assets.map(function member(asset) { return [asset.id, asset]; }));
                for (const anchor of anchors.slice(0, index + 1))
                    for (const message of anchor.suffix)
                        for (const block of message.content) {
                            const images = block.type === "image-ref" ? [block] : block.type === "tool-result" ? block.images ?? [] : [];
                            for (const image of images)
                                if (members.get(image.id)?.sha256 !== image.sha256 || members.get(image.id)?.width !== image.width || members.get(image.id)?.height !== image.height)
                                    throw new RuntimeError("RUNTIME_ERROR", "历史附件缺失或已损坏");
                        }
                for (const row of history.slice(0, selected.historyEnd))
                    for (const asset of row.attachments ?? []) {
                        if (!members.has(asset.id))
                            throw new RuntimeError("RUNTIME_ERROR", "展示附件缺失");
                    }
                const prefixRows = history.slice(0, selected.historyEnd);
                const messageIds = new Map(prefixRows.map(function identity(row) { return [row.id, scopedId(id, row.id)]; }));
                /** 仅在既有引用标题里重绑定已知消息身份，用户摘录的正文保持原样。 */
                function bindQuotes(content: string) {
                    return content.replace(/(^|\n\n)助手回复摘录（消息 ([\da-f-]{36})）(?=\n~{3,}\n)/gi, function bind(header, start, oldId) {
                        return messageIds.has(oldId) ? start + "助手回复摘录（消息 " + messageIds.get(oldId) + "）" : header;
                    });
                }
                snapshot = { version: 1, sourceTurnId: selected.turnId, sourceSessionId: sourceId, atTurnId: scopedId(id, selected.turnId), requestedTurnId: input.atTurnId, title, assets,
                    history: prefixRows.map(function bind(m) {
                        const refs = new Set([...(m.attachments ?? []).map(a => a.id), ...(attachmentIds.get(m.id) ?? [])]);
                        const attachments = Array.from(refs, function bindImage(ref) {
                            const asset = members.get(ref);
                            if (!asset)
                                throw new RuntimeError("RUNTIME_ERROR", "展示附件缺失");
                            return { id: ref, name: asset.name, mimeType: asset.mimeType, relativePath: ".local/session-uploads/" + id + "/" + asset.relativePath.split("/").at(-1) };
                        });
                        return { ...m, id: messageIds.get(m.id)!, content: m.role === "user" ? bindQuotes(m.content) : m.content, turnId: m.turnId ? scopedId(id, m.turnId) : undefined, attachments: attachments.length ? attachments : undefined };
                    }),
                    anchors: anchors.slice(0, index + 1).map(function bind(a) { return { ...a, turnId: scopedId(id, a.turnId), suffix: a.suffix.map(function bindMessage(m) { return m.role !== "user" ? m : { ...m, content: m.content.map(function bindBlock(b) { return b.type === "text" ? { ...b, text: bindQuotes(b.text) } : b; }) }; }) }; }) };
                await store.write(id, snapshot, prefixRows);
            }
            if (!existing) {
                await ports.sessionImageStore?.copyFrozen?.(sourceId, id, snapshot.assets);
                if (ports.sessionImageStore?.list) {
                    const copied = await ports.sessionImageStore.list(id);
                    const expected = new Map(snapshot.assets.map(function member(asset){return [asset.id,asset.sha256];}));
                    if (copied.length !== expected.size || copied.some(function differs(asset) { return expected.get(asset.id)!==asset.sha256; }))
                        throw new RuntimeError("RUNTIME_ERROR", "子会话附件清单不完整");
                }
                const now = ports.clock.now();
                const child: Session = { id, productMode: "work", workContextVersion: 1, projectId: source.projectId, persistenceMode: "durable", status: "idle", title: snapshot.title,
                    forkSource: { version: 1, sessionId: sourceId, turnId: snapshot.sourceTurnId }, defaultRunConfig: snapshot.anchors.at(-1)!.defaults, createdAt: now, updatedAt: now, schemaVersion: 1 };
                if (!await ports.sessionStore.createIfAbsent(child))
                    throw new RuntimeError("SESSION_MODE_MISMATCH", "无法发布分叉会话");
            }
            await store.releaseIntent(sourceId,id);
            return { sessionId: id, sourceSessionId: sourceId, atTurnId: snapshot.sourceTurnId, title: snapshot.title };
        });
    }
}
