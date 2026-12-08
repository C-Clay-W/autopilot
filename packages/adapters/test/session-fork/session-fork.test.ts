/** 两个 Node 宿主共用隔离状态根，验证发布、恢复及图片独立归属。 */
import { prepareSessionImages } from "../../../core/src/internal/kernel/session-images";
import { spawn } from "node:child_process";
import { it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { createAgentRuntime } from "@autopilot-agent/core";
import { initializeNodeStateRoot } from "../../src/node/state-root";
import { createNodeRuntimePorts } from "../../src/node/create-node-runtime-ports";
it("复制失败、目录发布失败及回执丢失均可用同一冻结清单重试", async function recover() {
    const base = path.resolve("../../.agent-tests/work-test/session-fork");
    fs.mkdirSync(base, { recursive: true });
    const workspaceRoot = fs.mkdtempSync(path.join(base, "host-"));
    const stateRoot = path.join(workspaceRoot, "state");
    initializeNodeStateRoot(stateRoot);
    const sampledImages: string[][] = [];
    function host() {
        const ports = createNodeRuntimePorts({ workspaceRoot, stateRoot });
        ports.credentialStore.resolve = async function credential() { return { apiKey: "fixture" }; };
        const runtime = createAgentRuntime({ ports, defaultRunConfig: { modelRef: { provider: "fixture", modelId: "vision" }, providerSettings: { routes: { fixture: { id: "fixture", apiProtocol: "openai-chat-completions", baseUrl: "https://fixture.invalid", credentialRef: { provider: "fixture", key: "key" }, models: [{ id: "vision", capabilities: { inputModalities: ["text", "image"], supportsToolCalls: true } }] } } }, modelSampler: { async sample(_messages, _tools, options) { sampledImages.push(Object.keys(options.imageData ?? {})); return { content: "可分叉", toolCalls: [], reasoningSummary: "", finishReason: "stop" }; } } } });
        return { ports, runtime };
    }
    const a = host(), b = host();
    const parent = await a.runtime.sessions.create({ title: "持久历史" });
    const turnId = crypto.randomUUID();
    const canvas = createCanvas(4, 4);
    async function upload(sessionId: string, color: string) {
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 4, 4);
        return a.ports.sessionImageStore!.put({ sessionId, name: "相同名称.png", mimeType: "image/png", bytes: canvas.toBuffer("image/png") });
    }
    const one = await upload(parent.id, "red"), two = await upload(parent.id, "blue");
    const userImage = { type: "image-ref" as const, id: one.id, width: one.width, height: one.height, sha256: one.sha256 };
    const toolImage = { type: "image-ref" as const, id: two.id, width: two.width, height: two.height, sha256: two.sha256 };
    const withImages: import("@autopilot-agent/core").AgentMessage[] = [{ role: "user", content: [{ type: "text", text: "早轮" }, userImage] },
        { role: "assistant", content: [{ type: "tool-call", id: "picture", name: "fixture", input: {} }] },
        { role: "user", content: [{ type: "tool-result", toolCallId: "picture", isError: false, content: [{ type: "text", text: "截图" }], images: [toolImage] }] },
        { role: "assistant", content: [{ type: "text", text: "可分叉" }] }];
    const save = a.ports.checkpointStore.save;
    a.ports.checkpointStore.save = function captured(sessionId, cp) { return save(sessionId, cp.status === "completed" ? { ...cp, messages: withImages } : cp); };
    for await (const _ of a.runtime.turns.start({ sessionId: parent.id, turnId, content: "早轮" })) { }
    a.ports.checkpointStore.save = save;
    const three = await upload(parent.id, "red");
    const intent = { sourceSessionId: parent.id, atTurnId: turnId, requestId: "fixed" };
    const copier = a.ports.sessionImageStore!.copyFrozen!;
    a.ports.sessionImageStore!.copyFrozen = async function fail(source, child, assets) { await copier(source, child, assets.slice(0, 1)); throw Error("copy interrupted"); };
    await expect(a.runtime.sessions.fork(intent)).rejects.toThrow("copy interrupted");
    expect(await b.runtime.sessions.list()).toHaveLength(1);
    // 独立 Node 进程经真实图片适配器提交；受理后的文件只能进入源会话。
    const childProcess = spawn(process.execPath, ["-e", "const {createNodeSessionImageStore}=require('@autopilot-agent/adapters');createNodeSessionImageStore(process.argv[1]).put({sessionId:process.argv[2],name:'late.png',mimeType:'image/png',bytes:Buffer.from(process.argv[3],'base64')}).catch(()=>process.exitCode=1)", workspaceRoot, parent.id, canvas.toBuffer("image/png").toString("base64")], { stdio: "ignore", windowsHide: true });
    await new Promise<void>(function wait(resolve, reject) { childProcess.once("error", reject); childProcess.once("exit", function finished(code) { if (code === 0)
        resolve();
    else
        reject(Error("上传子进程失败")); }); });
    const publish = b.ports.sessionStore.createIfAbsent;
    b.ports.sessionStore.createIfAbsent = async function fail() { throw Error("disk full"); };
    await expect(b.runtime.sessions.fork(intent)).rejects.toThrow("disk full");
    expect(await b.runtime.sessions.list()).toHaveLength(1);
    b.ports.sessionStore.createIfAbsent = async function loseReceipt(s) { await publish(s); throw Error("lost receipt"); };
    await expect(b.runtime.sessions.fork(intent)).rejects.toThrow("lost receipt");
    const c = host();
    const receipts = await Promise.all([b.runtime.sessions.fork(intent), c.runtime.sessions.fork(intent)]);
    expect(receipts[0]).toEqual(receipts[1]);
    const id = receipts[0].sessionId;
    const children = (await c.runtime.sessions.listAttachments({ sessionId: id })).items;
    expect(children.map(i => i.id).sort()).toEqual([one.id, two.id, three.id].sort());
    for (const image of children) {
        expect(image.relativePath).toContain(id);
        expect((await c.ports.sessionImageStore!.read({ sessionId: id, id: image.id })).image.sha256).toEqual(image.sha256);
    }
    await upload(id, "black");
    expect((await c.runtime.sessions.listAttachments({ sessionId: parent.id })).items).toHaveLength(4);
    await expect(a.runtime.sessions.fork({...intent,requestId:"abandoned"})).rejects.toThrow("copy interrupted");
    const abandoned=await c.ports.sessionForkStore!.pending(parent.id);
    expect(abandoned).toHaveLength(1);
    await c.runtime.sessions.delete(parent.id);
    expect(await c.ports.sessionForkStore!.read(abandoned[0])).toBeNull();
    expect(await c.ports.sessionImageStore!.list!(abandoned[0])).toEqual([]);
    const fresh = host();
    expect((await fresh.runtime.sessions.listAttachments({ sessionId: id })).items).toHaveLength(4);
    const loaded = await prepareSessionImages(withImages, fresh.ports.sessionImageStore, id, false, new Set());
    expect(Object.keys(loaded.imageData).sort()).toEqual([one.id, two.id].sort());
    expect(loaded.imageData[one.id].data).toBe(Buffer.from((await fresh.ports.sessionImageStore!.read({ sessionId: id, id: one.id })).bytes).toString("base64"));
    expect((await fresh.runtime.sessions.readForkHistory({ sessionId: id })).items.map(m => m.content)).toEqual(["早轮", "可分叉"]);
    for await (const _ of fresh.runtime.turns.start({ sessionId: id, content: "重开继续" })) { }
    expect(sampledImages.at(-1)?.sort()).toEqual([one.id, two.id].sort());
    const sibling = await fresh.runtime.sessions.fork({ sourceSessionId: id, requestId: "independent" });
    await fresh.runtime.sessions.delete(sibling.sessionId);
    expect((await fresh.runtime.sessions.listAttachments({ sessionId: id })).items).toHaveLength(4);
}, 60000);
it("一百轮历史一次边界扫描，含压缩分界及空附件", async function largeHistory() {
    const base = path.resolve("../../.agent-tests/work-test/session-fork");
    fs.mkdirSync(base, { recursive: true });
    const workspaceRoot = fs.mkdtempSync(path.join(base, "history-")), stateRoot = path.join(workspaceRoot, "state");
    initializeNodeStateRoot(stateRoot);
    const ports = createNodeRuntimePorts({ workspaceRoot, stateRoot }), runtime = createAgentRuntime({ ports });
    const session = await runtime.sessions.create({});
    let messages: import("@autopilot-agent/core").AgentMessage[] = [];
    session.presentation = { messages: [] };
    for (let n = 0; n < 100; n++) {
        const id = crypto.randomUUID();
        if (n === 50)
            messages = [{ role: "system", content: [{ type: "text", text: "已压缩历史摘要（manual）：前五十轮" }] }];
        const content = "问题" + n, answer = "结论" + n;
        messages = [...messages, { role: "user", content: [{ type: "text", text: content }] }, { role: "assistant", content: [{ type: "text", text: answer }] }];
        session.presentation.messages.push({ id: "prompt:" + id, turnId: id, role: "user", content, createdAt: n });
        await ports.turnStore.save({ id, sessionId: session.id, status: "completed", startedAt: n, completedAt: n, frozenRunConfig: { permissionMode: "ask", workContextVersion: 1, capabilityCeiling: { productMode: "work" } as never } });
        const cp = { turnId: id, messages, stepCount: 1, status: "completed" as const, completedCallIds: [], lease: { safeBoundarySeq: 1 } as never };
        await ports.checkpointStore.save(session.id, cp);
        await ports.transcriptStore.append(session.id, { version: 1, seq: 1, sessionId: session.id, turnId: id, timestamp: new Date(n).toISOString(), event: { type: "turn_completed", turnId: id, checkpoint: { ...cp, messages: [] } } } as never);
    }
    await runtime.sessions.save(session);
    let scans = 0;
    const read = ports.checkpointStore.readForkBoundaries!;
    ports.checkpointStore.readForkBoundaries = async function count(id) { scans++; return read(id); };
    const start = performance.now(), heap = process.memoryUsage().heapUsed;
    const child = await runtime.sessions.fork({ sourceSessionId: session.id, requestId: "hundred" });
    const snapshot = await ports.sessionForkStore!.read(child.sessionId);
    expect(scans).toBe(1);
    expect(snapshot?.anchors).toHaveLength(100);
    expect(snapshot?.history).toHaveLength(200);
    console.info(JSON.stringify({ turns: 100, scans, elapsedMs: Math.round(performance.now() - start), heapDelta: process.memoryUsage().heapUsed - heap, bytes: Buffer.byteLength(JSON.stringify(snapshot)) }));
}, 60000);
it("缺失或损坏的已提交附件阻止发布，修复后按原清单恢复", async function corruptMember() {
    const base = path.resolve("../../.agent-tests/work-test/session-fork");
    fs.mkdirSync(base, { recursive: true });
    const workspaceRoot = fs.mkdtempSync(path.join(base, "corrupt-")), stateRoot = path.join(workspaceRoot, "state");
    initializeNodeStateRoot(stateRoot);
    const ports = createNodeRuntimePorts({ workspaceRoot, stateRoot });
    const runtime = createAgentRuntime({ ports, defaultRunConfig: { modelSampler: { async sample() { return { content: "回答", toolCalls: [], reasoningSummary: "", finishReason: "stop" }; } } } });
    const session = await runtime.sessions.create({});
    for await (const _ of runtime.turns.start({ sessionId: session.id, content: "问题" })) { }
    const store = ports.sessionImageStore!, bytes = createCanvas(4, 4).toBuffer("image/png");
    const asset = await store.put({ sessionId: session.id, name: "f.png", bytes });
    const file = path.join(workspaceRoot, asset.relativePath), original = fs.readFileSync(file);
    fs.writeFileSync(file, Buffer.alloc(original.length));
    const intent = { sourceSessionId: session.id, requestId: "recover" };
    await expect(runtime.sessions.fork(intent)).rejects.toThrow();
    expect(await runtime.sessions.list()).toHaveLength(1);
    await store.put({ sessionId: session.id, name: "later.png", bytes });
    fs.unlinkSync(file);
    await expect(runtime.sessions.fork(intent)).rejects.toThrow();
    fs.writeFileSync(file, original);
    const result = await runtime.sessions.fork(intent);
    expect((await runtime.sessions.listAttachments({ sessionId: result.sessionId })).items.map(i => i.id)).toEqual([asset.id]);
    await expect(runtime.sessions.fork({ ...intent, atTurnId: result.atTurnId })).rejects.toMatchObject({ code: "TURN_FROZEN_MISMATCH" });
});

it("源删除和新增上传与分叉竞争时，分支只取得冻结资源",async function concurrentOperations(){
  const base=path.resolve("../../.agent-tests/work-test/session-fork");
  fs.mkdirSync(base,{recursive:true});
  const workspaceRoot=fs.mkdtempSync(path.join(base,"race-")),stateRoot=path.join(workspaceRoot,"state");
  initializeNodeStateRoot(stateRoot);
  const a=createNodeRuntimePorts({workspaceRoot,stateRoot}),b=createNodeRuntimePorts({workspaceRoot,stateRoot});
  const first=createAgentRuntime({ports:a,defaultRunConfig:{modelSampler:{async sample(){return {content:"终点",reasoningSummary:"",toolCalls:[],finishReason:"stop"};}}}});
  const second=createAgentRuntime({ports:b});
  const session=await first.sessions.create({});
  for await(const _ of first.turns.start({sessionId:session.id,content:"冻结"})){}
  const bytes=createCanvas(4,4).toBuffer("image/png");
  const original=await a.sessionImageStore!.put({sessionId:session.id,name:"初始.png",bytes});
  let begin!:()=>void,finish!:()=>void;
  const copying=new Promise<void>(function ready(resolve){begin=resolve;});
  const resume=new Promise<void>(function wait(resolve){finish=resolve;});
  const copy=a.sessionImageStore!.copyFrozen!;
  a.sessionImageStore!.copyFrozen=async function hold(source,child,assets){begin();await resume;return copy(source,child,assets);};
  const fork=first.sessions.fork({sourceSessionId:session.id,requestId:"race"});
  await copying;
  const deleting=second.sessions.delete(session.id);
  await b.sessionImageStore!.put({sessionId:session.id,name:"后来.png",bytes});
  finish();
  const [receipt,removed]=await Promise.all([fork,deleting]);
  expect(removed).toBe(true);
  expect((await second.sessions.listAttachments({sessionId:receipt.sessionId})).items.map(i=>i.id)).toEqual([original.id]);
  expect(await second.sessions.list()).toHaveLength(1);
},30000);