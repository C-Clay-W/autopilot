/** 第五批执行自检：真实 Core、Web Runner 和短生命周期本机 Job，采样固定且离线。 */
import { mkdtemp, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createNodeHostExecutionSandboxPort } from "@autopilot-agent/adapters";
import { createAgentRuntime, createMemoryPorts, type ModelSampler } from "@autopilot-agent/core";
import { readWebCreatedThreads } from "@/lib/runtime-host/web-thread-presentation";
import { replayWebPresentation } from "@/lib/runtime-host/web-presentation-adapter";
import { restoreWebInputPresentation } from "@/lib/runtime-host/web-input-presentation";
import { WEB_THREAD_ALLOWED_TOOLS, WEB_THREAD_PRINCIPAL_ID } from "@/lib/workspace-host/web-thread-capability";
import { createWebThreadHost, type WebThreadHost } from "@/lib/workspace-host/web-thread-host";
import { createWebTurnHost } from "@/lib/workspace-host/web-turn-host";
import { createWebTurnStream } from "@/lib/workspace-host/web-turn-stream";
import { createWebQueuedTurnPreparer } from "@/lib/workspace-host/web-queued-turn";

const model = { provider: "firstParty", modelId: "gpt-6.1-terra" };
const jobTools = ["start_background_job", "list_background_jobs", "read_background_job", "stop_background_job"];
const oldTools = WEB_THREAD_ALLOWED_TOOLS.filter(function old(name) { return !jobTools.includes(name); });

/** 固定调用与回答，不创建 Provider 客户端。 */
function call(name: string, input: Record<string, unknown>, id = name) {
  return { content: "", toolCalls: [{ id, name, input }], reasoningSummary: "", finishReason: "tool_calls" as const };
}
function answer(content: string) {
  return { content, toolCalls: [], reasoningSummary: "", finishReason: "stop" as const };
}

/** 每次装配共享同一份已造好的状态，以便复验重启后的旧组冻结目录。 */
async function setup(workspaceRoot: string, modelSampler: ModelSampler, previous?: Awaited<ReturnType<typeof storedState>>) {
  const { ports, root } = previous ?? await storedState(workspaceRoot);
  let host: WebThreadHost | undefined;
  const scope = { workspaceId: "p5-workspace", projectId: root.projectId! };
  const capability = {
    ...scope, stateRootId: "p5-state", executionHost: "web-work-v1",
    modelCatalog: [model], allowedTools: WEB_THREAD_ALLOWED_TOOLS,
    humanPrincipalId: WEB_THREAD_PRINCIPAL_ID, allowRootGroupBootstrap: true,
    onThreadCreated() { host?.ensureStarted(); host?.kick(); },
  };
  const runtime = createAgentRuntime({ ports, defaultRunConfig: {
    modelSampler, threads: capability, workspaceRoot, workspaceTrusted: true, permissionMode: "full_access", sandboxMode: "workspace-write",
  } });
  const prepareQueuedTurn = createWebQueuedTurnPreparer({ runtime, compositionRoot: {
    async prepareTurnContext() { return undefined; },
    async resolveSelectedSkills() { return { skills: [], pinnedSkills: [], diagnostics: [] }; },
    createAttachmentInstruction() { return undefined; },
    createSelectedSkillsInstruction() { return undefined; },
  } as unknown as Parameters<typeof createWebQueuedTurnPreparer>[0]["compositionRoot"] });
  const turnHost = createWebTurnHost({ runtime, ports, prepareQueuedTurn });
  host = createWebThreadHost({ ...scope, stateRootId: capability.stateRootId, workspaceRoot, ports, runtime, capability, turnHost });
  return { root, scope, capability, runtime, host, turnHost, ports };
}

/** 只让短命 Node 夹具通过明确配置的 Windows 宿主执行模式启动。 */
async function storedState(workspaceRoot: string) {
  const ports = createMemoryPorts(workspaceRoot);
  ports.sandboxPort = createNodeHostExecutionSandboxPort();
  const runtime = createAgentRuntime({ ports });
  const root = await runtime.sessions.create({ title: "第五批父会话", defaultRunConfig: { permissionMode: "full_access" } });
  return { ports, root };
}

/** 区分真实宿主的持久事件与测试模型自己的声明。 */
async function toolResults(f: Awaited<ReturnType<typeof setup>>, sessionId: string) {
  return (await f.ports.transcriptStore.getEvents(sessionId)).flatMap(function result(item) {
    return item.event.type === "tool_result" ? [item.event] : [];
  });
}

it("新 Web 主控创建并投递，子 Runner 执行四个 Job 工具且 Job 由子会话持有", async function realChildJob() {
  const workspaceRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "work-p5-job-")));
  const script = path.join(workspaceRoot, "p5-job.cjs");
  await writeFile(script, "console.log('P5-STDOUT'); console.error('P5-STDERR'); setTimeout(function exit(){}, 12000);");
  let f!: Awaited<ReturnType<typeof setup>>;
  let parentSteps = 0, childSteps = 0, stopSteps = 0;
  let childId: string | undefined, jobId: string | undefined;
  const sampler: ModelSampler = { async sample(messages, tools) {
    const names = tools.map(function name(tool) { return tool.function.name; });
    const prompt = JSON.stringify(messages.findLast(function user(message) {
      return message.role === "user" && message.content.some(function prompt(block) { return block.type === "text" && block.text.includes("P5_"); });
    })?.content ?? []);
    if (prompt.includes("P5_CHILD_STOP")) {
      expect(names).toEqual(expect.arrayContaining(jobTools));
      return ++stopSteps === 1 ? call("stop_background_job", { jobId }) : answer("停止完成");
    }
    if (prompt.includes("P5_CHILD_JOB")) {
      expect(names).toEqual(expect.arrayContaining(jobTools));
      expect(names).not.toContain("browser");
      childSteps++;
      if (childSteps === 1) return call("start_background_job", { program: process.execPath, args: ["p5-job.cjs"], cwd: "." });
      if (childSteps === 2) return call("list_background_jobs", {});
      if (childSteps === 3) {
        const jobs = f.runtime.jobs.forSession({ workspaceId: workspaceRoot, sessionId: childId! });
        jobId = (await jobs.list()).jobs[0]?.jobId;
        return call("read_background_job", { jobId, waitMs: 2000 });
      }
      return answer("子会话保留本机 Job");
    }
    expect(names).toEqual(expect.arrayContaining(jobTools));
    parentSteps++;
    if (parentSteps === 1) return call("create_thread", { title: "作业子会话", modelRef: model, reasoningEffort: "medium" }, "create-good");
    if (parentSteps === 2) {
      const group = (await f.host.facade().groupOf({ protocolVersion: 1, threadId: f.root.id })).group!;
      childId = (await f.ports.threadStore.readControl(group.groupId))?.members.find(function child(member) { return member.parentThreadId === f.root.id; })?.threadId;
      return call("send_thread", { threadId: childId, mode: "run", content: "P5_CHILD_JOB" });
    }
    if (parentSteps === 3) return call("create_thread", { title: "非法模型", modelRef: { provider: "other", modelId: "invalid" } }, "create-bad");
    return answer("父会话收尾");
  } };
  f = await setup(workspaceRoot, sampler);
  try {
    const main = f.turnHost.start({ sessionId: f.root.id, turnId: "p5-master", content: "P5_PARENT" });
    expect(await f.turnHost.waitSettled(main.turnId, 5000)).toBe(true);
    expect(childId).toBeTruthy();
    const child = childId!;
    const group = (await f.host.facade().groupOf({ protocolVersion: 1, threadId: child })).group!;
    expect(group.allowedTools).toEqual(expect.arrayContaining(jobTools));
    const readOnly = await new Response(createWebTurnStream({ ports: f.ports, host: f.turnHost, workScope: f.scope, sessionId: f.root.id, turnId: main.turnId, signal: new AbortController().signal })).text();
    expect(readOnly).toContain('"createdThreads":[{"id":"' + child + '"');
    const terminal = readOnly.split("\n").find(function summary(line) { return line.includes('"createdThreads"'); });
    expect(terminal).not.toContain("非法模型");
    const events = await f.ports.transcriptStore.getEvents(f.root.id);
    const restored = await readWebCreatedThreads(f.ports, f.scope, f.root.id, [...events, ...events]);
    expect(restored.get(main.turnId)).toEqual([{ id: child, title: "作业子会话", summary: "已创建协作会话" }]);
    expect((await readWebCreatedThreads(f.ports, { ...f.scope, workspaceId: "other-workspace" }, f.root.id, events)).size).toBe(0);

    const policy = await vi.waitFor(async function pendingApproval() {
      const state = await f.runtime.turns.getRecoverableState({ sessionId: child });
      expect(state?.approval?.toolName).toBe("start_background_job");
      expect(await f.runtime.jobs.forSession({ workspaceId: workspaceRoot, sessionId: child }).list()).toMatchObject({ jobs: [] });
      return state!;
    }, { timeout: 5000 });
    await f.runtime.approvals.submit({ sessionId: child, turnId: policy.turnId, approvalId: policy.approval!.approvalId, decision: "allow_once" });
    expect(await f.runtime.turns.requestInteractionContinuation({ sessionId: child, turnId: policy.turnId, approvalId: policy.approval!.approvalId })).toMatchObject({ queued: true });
    f.host.kick();
    await vi.waitFor(async function childFinished() { expect((await f.ports.turnStore.get(policy.turnId))?.status).toBe("completed"); }, { timeout: 6000 });
    expect((await f.ports.turnStore.get(policy.turnId))?.frozenRunConfig).toMatchObject({ modelRef: model, reasoningProfile: { effort: "medium" } });
    const owner = f.runtime.jobs.forSession({ workspaceId: workspaceRoot, sessionId: child });
    const parent = f.runtime.jobs.forSession({ workspaceId: workspaceRoot, sessionId: f.root.id });
    expect((await owner.list()).jobs).toMatchObject([{ jobId, canStop: true, status: "running" }]);
    expect((await parent.list()).jobs).toEqual([]);
    await expect(parent.read({ jobId: jobId! })).rejects.toMatchObject({ code: "JOB_NOT_FOUND" });
    await expect(parent.stop({ jobId: jobId!, source: "host" })).rejects.toMatchObject({ code: "JOB_NOT_FOUND" });
    await vi.waitFor(async function logsArrive() { expect((await owner.read({ jobId: jobId! })).output).toMatchObject({ stdout: { text: expect.stringContaining("P5-STDOUT") }, stderr: { text: expect.stringContaining("P5-STDERR") } }); });
    const jobs = await toolResults(f, child);
    expect(jobs.map(function status(event) { return [event.toolName, event.result.status]; })).toEqual(expect.arrayContaining(jobTools.slice(0, 3).map(function success(name) { return [name, "success"]; })));
    await f.host.facade().send({ protocolVersion: 1, groupId: group.groupId, threadId: child, requestId: "p5-stop", mode: "run", content: "P5_CHILD_STOP" });
    f.host.kick();
    await vi.waitFor(async function stoppedByChild() { expect((await owner.read({ jobId: jobId! })).job.status).toBe("stopped"); }, { timeout: 6000 });
    expect((await toolResults(f, child)).find(function stopped(event) { return event.toolName === "stop_background_job"; })?.result.status).toBe("success");
  } finally {
    await f.host.stop();
    try { await f.runtime.jobs.shutdown(); }
    catch {
      // 沙箱禁止本机进程树停止时仍等夹具自然退出，保留前面断言的原始失败。
      if (childId && jobId) await vi.waitFor(async function naturallyExited() {
        const job = await f.runtime.jobs.forSession({ workspaceId: workspaceRoot, sessionId: childId! }).read({ jobId: jobId! });
        expect(job.job.canStop).toBe(false);
      }, { timeout: 13000 });
    }
    await unlink(script);
    await rmdir(workspaceRoot);
  }
}, 25000);

it("旧协作组在新 Web Runtime 重开、创建成员和调用时仍以原冻结目录为准", async function oldGroupStaysFrozen() {
  const workspaceRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "work-p5-old-")));
  const prior = await storedState(workspaceRoot);
  let f!: Awaited<ReturnType<typeof setup>>;
  let sampled = false;
  const sampler: ModelSampler = { async sample(_messages, tools) {
    expect(tools.some(function job(tool) { return jobTools.includes(tool.function.name); })).toBe(false);
    if (sampled) return answer("旧组范围保持");
    sampled = true;
    return call("list_background_jobs", {});
  } };
  f = await setup(workspaceRoot, sampler, prior);
  try {
    const old = f.runtime.threads.bind({ ...f.capability, allowedTools: oldTools, actor: { kind: "human", principalId: WEB_THREAD_PRINCIPAL_ID } });
    const { group: { groupId } } = await old.enable({ protocolVersion: 1, requestId: "old-create", rootThreadId: f.root.id });
    await f.host.stop();
    f = await setup(workspaceRoot, sampler, prior);
    f.host.ensureStarted();
    const threads = f.host.facade();
    const { threadId } = await threads.create({ protocolVersion: 1, groupId, requestId: "new-in-old", parentThreadId: f.root.id, title: "旧组里的新成员" });
    await threads.send({ protocolVersion: 1, groupId, threadId, mode: "run", content: "验证旧工具范围", requestId: "old-run" });
    f.host.kick();
    await vi.waitFor(function sampledChild() { expect(sampled).toBe(true); }, { timeout: 6000 });
    await vi.waitFor(async function finishedChild() { expect((await f.ports.turnStore.getLatest(threadId))?.status).not.toBe("running"); });
    expect((await toolResults(f, threadId)).some(function executed(event) { return event.toolName === "list_background_jobs" && event.result.status === "success"; })).toBe(false);
    expect((await f.ports.threadStore.readControl(groupId))?.group.allowedTools).toEqual(oldTools);
  } finally { await f.host.stop(); await f.runtime.jobs.shutdown(); await rmdir(workspaceRoot); }
}, 15000);

it("外部暂停后恢复原子 Turn，消费新引导并在成功后接续已排队输入", async function resumedChildConsumesInputs() {
  const workspaceRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "work-p5-resume-")));
  let samples = 0;
  let release!: () => void;
  const gate = new Promise<void>(function pause(resolve) { release = resolve; });
  const sampler: ModelSampler = { async sample(_messages, _tools, options) {
    samples++;
    if (samples === 1) await new Promise<void>(function wait(_resolve, reject) {
      options.signal?.addEventListener("abort", function cancel() { reject(new Error("fixture interrupted")); }, { once: true });
    });
    if (samples === 2) await gate;
    return answer("子会话继续完成");
  } };
  const f = await setup(workspaceRoot, sampler);
  try {
    f.host.ensureStarted();
    const threads = f.host.facade();
    const { group: { groupId } } = await threads.enable({ protocolVersion: 1, requestId: "resume-group", rootThreadId: f.root.id });
    const { threadId } = await threads.create({ protocolVersion: 1, groupId, requestId: "resume-child", parentThreadId: f.root.id, modelRef: model, reasoningEffort: "medium" });
    await threads.send({ protocolVersion: 1, groupId, threadId, requestId: "resume-start", mode: "run", content: "原任务" });
    f.host.kick();
    await vi.waitFor(function started() { expect(samples).toBe(1); });
    const turnId = (await f.ports.turnStore.getLatest(threadId))!.id;
    await threads.interrupt({ protocolVersion: 1, groupId, threadId, expectedTurnId: turnId, requestId: "resume-stop" });
    f.host.kick();
    await vi.waitFor(async function interrupted() { expect((await f.ports.turnStore.get(turnId))?.status).toBe("interrupted"); }, { timeout: 5000 });
    await threads.resume({ protocolVersion: 1, groupId, threadId, expectedTurnId: turnId, requestId: "resume-again" });
    f.host.kick();
    await vi.waitFor(function resumed() { expect(samples).toBe(2); }, { timeout: 5000 });
    const steer = await f.runtime.turns.steer({ sessionId: threadId, turnId, clientMessageId: "resume-steer", delivery: "steer", content: "恢复后补充" });
    const queued = await f.runtime.inbox.post({ sessionId: threadId, clientMessageId: "resume-queue", delivery: "queue", content: "子会话下一轮" });
    release();
    await vi.waitFor(async function queueConsumed() {
      const inputs = await f.runtime.inbox.list({ sessionId: threadId });
      expect(inputs.find(function job(item) { return item.inputId === queued.inputId; })).toMatchObject({ status: "consumed" });
    }, { timeout: 5000 });
    const final = await f.ports.turnStore.get(turnId);
    expect(final).toMatchObject({ status: "completed", frozenRunConfig: { modelRef: model, reasoningProfile: { effort: "medium" } } });
    const events = await f.ports.transcriptStore.getEvents(threadId);
    const start = events.findLast(function resumed(item) { return item.turnId === turnId && item.event.type === "turn_started"; })!;
    const consumed = events.find(function joined(item) { return item.event.type === "input_consumed" && item.event.inputId === steer.inputId; })!;
    expect(consumed.turnId).toBe(turnId);
    expect(consumed.seq).toBeGreaterThan(start.seq);
    const state = restoreWebInputPresentation(replayWebPresentation(events), events, await f.runtime.inbox.list({ sessionId: threadId }));
    expect(state.items).toContainEqual(expect.objectContaining({ kind: "input_notice", state: "consumed", inputId: steer.inputId, position: expect.objectContaining({ turnId }) }));
    const observed = await threads.events({ protocolVersion: 1, groupId });
    expect(observed.items.filter(function segment(item) { return item.threadId === threadId && item.turnId === turnId && item.kind === "turn_started"; })).toHaveLength(2);
    await vi.waitFor(async function cachedOnce() {
      const messages = (await f.runtime.sessions.get(threadId)).presentation?.messages ?? [];
      expect(messages.filter(function same(message) { return message.role === "assistant" && message.turnId === turnId; })).toEqual([expect.objectContaining({ content: "子会话继续完成" })]);
    });
  } finally { release(); await f.host.stop(); await f.runtime.jobs.shutdown(); await rmdir(workspaceRoot); }
}, 18000);
