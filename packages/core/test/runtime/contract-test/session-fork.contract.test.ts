/** 普通 Work 真实 start 链上的分叉边界与再分叉契约。 */
import { expect, it } from "vitest";
import { createMemoryPorts } from "../../../src/runtime/adapters/memory";
import { createAgentRuntime } from "../../../src/runtime/public/create-agent-runtime";
import { getAgentMessageText, createAgentTextMessage } from "../../../src/internal/types/agent-message";
it("从中间回复创建独立上下文，compact 不倒灌，删父可继续与再分叉", async function forkAtB() {
    const ports = createMemoryPorts(), requests: string[][] = [], sampling: Array<[
        string | undefined,
        string | undefined
    ]> = [];
    ports.clock.now = function sameMillisecond() { return 1000; };
    const runtime = createAgentRuntime({ ports, defaultRunConfig: { modelRef: { provider: "fixture", modelId: "X" }, reasoningProfile: { effort: "high" }, modelSampler: { async sample(messages, _tools, options) {
                    sampling.push([options.model, options.reasoningEffort]);
                    requests.push(messages.filter(function conversation(m) { return m.role !== "system" || getAgentMessageText(m).includes("后续摘要"); }).map(getAgentMessageText));
                    return { content: "回答" + getAgentMessageText(messages.at(-1)!), toolCalls: [], reasoningSummary: "", finishReason: "stop" };
                } } } });
    const parent = await runtime.sessions.create({ title: "方案" });
    async function send(sessionId: string, content: string) {
        const events = [];
        for await (const e of runtime.turns.start({ sessionId, turnId: content, content }))
            events.push(e);
        expect(events.at(-1)?.type).toBe("turn_completed");
    }
    await send(parent.id, "A");
    await send(parent.id, "B");
    const before = await ports.checkpointStore.getByTurn(parent.id, "B");
    await ports.checkpointStore.save(parent.id, { ...before!, messages: [createAgentTextMessage("system", "已压缩历史摘要（manual）：后续摘要")] });
    await runtime.sessions.setDefaultRunConfig(parent.id, { modelRef: { provider: "fixture", modelId: "Y" } });
    await send(parent.id, "C");
    const input = { sourceSessionId: parent.id, atTurnId: "B", requestId: "intent" };
    const child = await runtime.sessions.fork(input);
    expect(await runtime.sessions.fork(input)).toEqual(child);
    expect(requests).toHaveLength(3);
    expect(await runtime.sessions.get(child.sessionId)).toMatchObject({ title: "Fork：方案", defaultRunConfig: { modelRef: { modelId: "X" }, reasoningProfile: { effort: "high" } } });
    const rows = await runtime.sessions.readForkHistory({ sessionId: child.sessionId });
    expect(rows.items.map(m => m.content)).toEqual(["A", "回答A", "B", "回答B"]);
    await runtime.sessions.delete(parent.id);
    await send(child.sessionId, "D");
    await send(child.sessionId, "E");
    expect(sampling[3]).toEqual(["X", "high"]);
    expect(requests[3].filter(Boolean)).toEqual(["A", "回答A", "B", "回答B", "D"]);
    expect(requests[4].filter(Boolean)).toEqual(["A", "回答A", "B", "回答B", "D", "回答D", "E"]);
    expect((await ports.turnStore.get("D"))?.frozenRunConfig).toMatchObject({ modelRef: { modelId: "X" }, reasoningProfile: { effort: "high" } });
    const grand = await runtime.sessions.fork({ sourceSessionId: child.sessionId, atTurnId: rows.items[1].turnId, requestId: "again" });
    await send(grand.sessionId, "F");
    expect(requests.at(-1)?.filter(Boolean)).toEqual(["A", "回答A", "F"]);
});
it("新宿主缺少该模型时零请求，重选后携带压缩摘要和完整工具对", async function modelAndTools() {
    const ports = createMemoryPorts();
    const modelRef = { provider: "fixture", modelId: "X" };
    const runtime = createAgentRuntime({ ports, defaultRunConfig: { modelRef, modelSampler: { async sample() { return { content: "安全结论", toolCalls: [], reasoningSummary: "", finishReason: "stop" }; } } } });
    const parent = await runtime.sessions.create({});
    for await (const _ of runtime.turns.start({ sessionId: parent.id, turnId: "first", content: "原始问题" })) { }
    const cp = (await ports.checkpointStore.getByTurn(parent.id, "first"))!;
    await ports.checkpointStore.save(parent.id, { ...cp, messages: [
            createAgentTextMessage("system", "已压缩历史摘要（manual）：早期结论"),
            { role: "assistant", adapterReplayState: { apiProtocol: "openai-responses", value: "旧响应标识" }, content: [{ type: "reasoning", text: "私有思考" }, { type: "tool-call", id: "tool1", name: "read_file", input: { path: "a" } }] },
            { role: "user", content: [{ type: "tool-result", toolCallId: "tool1", isError: false, content: [{ type: "text", text: "文件结果" }] }] },
            createAgentTextMessage("assistant", "原答复"),
        ] });
    for await (const _ of runtime.turns.start({ sessionId: parent.id, turnId: "second", content: "追问" })) { }
    const child = await runtime.sessions.fork({ sourceSessionId: parent.id, requestId: "tool-fork" });
    const calls: string[] = [];
    ports.credentialStore.resolve = async function credential() { return { apiKey: "fixture" }; };
    const host = createAgentRuntime({ ports, defaultRunConfig: { providerSettings: { routes: { fixture: { id: "fixture", apiProtocol: "openai-chat-completions", baseUrl: "https://fixture.invalid", credentialRef: { provider: "fixture", key: "fixture" }, models: [{ id: "Y" }] } } }, modelSamplerFactory: {
                create(options) { return { async sample(messages) { calls.push(JSON.stringify([options?.ref, messages])); return { content: "ok", reasoningSummary: "", toolCalls: [], finishReason: "stop" }; } }; },
                getSupportedProviders() { return ["fixture"]; }
            } } });
    async function send() { for await (const _ of host.turns.start({ sessionId: child.sessionId, content: "子问题" })) { } }
    await expect(send()).rejects.toMatchObject({ code: "MODEL_NOT_SUPPORTED" });
    expect(calls).toHaveLength(0);
    await host.sessions.setDefaultRunConfig(child.sessionId, { modelRef: { provider: "fixture", modelId: "Y" } });
    await send();
    expect(calls).toHaveLength(1);
    for (const marker of ["早期结论", "tool-call", "tool-result", "文件结果", "子问题"])
        expect(calls[0]).toContain(marker);
    for (const marker of ["私有思考", "旧响应标识", "原始问题"])
        expect(calls[0]).not.toContain(marker);
});
it("首发写 checkpoint 前失败仍能使用原 seed，缺失已完成的本地历史则拒绝", async function retrySeed() {
    const ports = createMemoryPorts();
    const requests: string[][] = [];
    const runtime = createAgentRuntime({ ports, defaultRunConfig: { modelSampler: { async sample(messages) { requests.push(messages.filter(m => m.role !== "system").map(getAgentMessageText)); return { content: "随机结论", reasoningSummary: "", toolCalls: [], finishReason: "stop" }; } } } });
    const parent = await runtime.sessions.create({});
    async function send(sessionId: string, content: string) { for await (const _ of runtime.turns.start({ sessionId, content })) { } }
    await send(parent.id, "父输入");
    const child = await runtime.sessions.fork({ sourceSessionId: parent.id, requestId: "retry" });
    const save = ports.checkpointStore.save.bind(ports.checkpointStore);
    ports.checkpointStore.save = async function fail() { throw Error("fixture disk failure"); };
    await expect(send(child.sessionId, "首发")).rejects.toThrow();
    expect(requests).toHaveLength(1);
    ports.checkpointStore.save = save;
    await send(child.sessionId, "重试");
    expect(requests[1]).toEqual(["父输入", "随机结论", "重试"]);
    await ports.checkpointStore.deleteBySession(child.sessionId);
    await expect(send(child.sessionId, "损坏")).rejects.toMatchObject({ code: "CANONICAL_MESSAGE_INVALID" });
    expect(requests).toHaveLength(2);
});
it("拒绝未闭合工具对、外部回合和伪造来源，创建不采样", async function rejectInvalidBoundary() {
    const ports = createMemoryPorts();
    const runtime = createAgentRuntime({ ports, defaultRunConfig: { modelSampler: { async sample() { return { content: "终点", reasoningSummary: "", toolCalls: [], finishReason: "stop" }; } } } });
    const s = await runtime.sessions.create({}), other = await runtime.sessions.create({});
    for await (const _ of runtime.turns.start({ sessionId: s.id, turnId: "local", content: "请求" })) { }
    await expect(runtime.sessions.fork({ sourceSessionId: other.id, atTurnId: "local", requestId: "x" })).rejects.toMatchObject({ code: "TURN_NOT_FOUND" });
    const read = ports.checkpointStore.readForkBoundaries!.bind(ports.checkpointStore);
    ports.checkpointStore.readForkBoundaries = async function invalid(id) { const m = await read(id); m.get("local")!.completed!.messages.push({ role: "assistant", content: [{ type: "tool-call", id: "orphan", name: "fixture", input: {} }] }); return m; };
    await expect(runtime.sessions.fork({ sourceSessionId: s.id, atTurnId: "local", requestId: "invalid" })).rejects.toMatchObject({ code: "CANONICAL_MESSAGE_INVALID" });
    await expect(runtime.sessions.save({ ...other, forkSource: { version: 1, sessionId: s.id, turnId: "local" } })).rejects.toMatchObject({ code: "SESSION_MODE_MISMATCH" });
    expect(await runtime.sessions.list()).toHaveLength(2);
});
it("从活动父轮的上一回复分叉只继承已消费引导", async function steerBoundary() {
    const ports = createMemoryPorts();
    const runtime = createAgentRuntime({ ports, defaultRunConfig: { modelSampler: { async sample() { return { content: "结论", toolCalls: [], reasoningSummary: "", finishReason: "stop" }; } } } });
    const parent = await runtime.sessions.create({});
    const run = runtime.turns.start({ sessionId: parent.id, turnId: "A", content: "相同" });
    for await (const event of run) {
        if (event.type === "turn_started")
            await runtime.turns.steer({ sessionId: parent.id, turnId: "A", content: "追加事实", delivery: "steer" });
    }
    let child = "";
    for await (const event of runtime.turns.start({ sessionId: parent.id, turnId: "B", content: "相同" })) {
        if (event.type !== "turn_started")
            continue;
        await runtime.turns.steer({ sessionId: parent.id, turnId: "B", content: "等待下一轮", delivery: "queue" });
        child = (await runtime.sessions.fork({ sourceSessionId: parent.id, requestId: "active" })).sessionId;
        expect((await runtime.sessions.get(parent.id))?.activeTurnId).toBe("B");
        expect(await runtime.inbox.list({ sessionId: child })).toEqual([]);
        expect((await runtime.sessions.get(child))?.activeTurnId).toBeUndefined();
    }
    const page = await runtime.sessions.readForkHistory({ sessionId: child });
    expect(page.items.map(m => m.content)).toEqual(["相同", "追加事实", "结论"]);
    expect((await runtime.inbox.list({ sessionId: parent.id })).some(i => i.content === "等待下一轮" && i.status === "pending")).toBe(true);
});

it("实际手动 compact 在所点回复前后各执行一次，子首发只带此前生效的摘要",async function realCompaction(){
  const ports=createMemoryPorts(),requests:string[]=[];
  const runtime=createAgentRuntime({ports,defaultRunConfig:{modelSampler:{async sample(messages){requests.push(JSON.stringify(messages));return {content:"正常结论",toolCalls:[],reasoningSummary:"",finishReason:"stop"};}}}});
  const source=await runtime.sessions.create({});
  async function send(id:string,turnId:string){for await(const _ of runtime.turns.start({sessionId:id,turnId,content:turnId})){}}
  async function compact(turnId:string,summary:string){
    const compactHost=createAgentRuntime({ports,defaultRunConfig:{modelSampler:{async sample(){return {content:summary,reasoningSummary:"",toolCalls:[],finishReason:"stop"};}}}});
    const result=await compactHost.turns.compact({sessionId:source.id,turnId,trigger:"manual",preserveRecentTurns:0,targetTokens:10000});
    expect(result.outcome).toBe("changed");
  }
  await send(source.id,"A");
  await compact("A","来源早摘要");
  await send(source.id,"B");
  await compact("B","终点后摘要");
  await send(source.id,"C");
  const child=await runtime.sessions.fork({sourceSessionId:source.id,atTurnId:"B",requestId:"compact"});
  await send(child.sessionId,"D");
  expect(requests.at(-1)).toContain("来源早摘要");
  expect(requests.at(-1)).not.toContain("终点后摘要");
  expect((await runtime.sessions.readForkHistory({sessionId:child.sessionId})).items.map(m=>m.content)).toEqual(["A","正常结论","B","正常结论"]);
});