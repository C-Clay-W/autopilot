/** 通过正常 Work 消息处理器、TurnHost 和 Core 验证续做、手动压缩及重开，固定采样只用于夹具。 */
import { expect, it } from "vitest";
import { createAgentRuntime, createMemoryPorts, type ModelSampler } from "@autopilot-agent/core";
import { POST as submit } from "@/app/api/sessions/[id]/messages/route";
import { GET as history } from "@/app/api/sessions/[id]/route";
import { createWebTurnHost } from "@/lib/workspace-host/web-turn-host";
import { runWithWorkspaceRequestContext } from "@/lib/workspace-host/web-workspace-session";
import type { WebWorkspaceContext } from "@/lib/workspace-host/web-workspace-host";

/** 验证普通 Work 真实启动与 compact 共同使用冻结采样器和持久存储。 */
it("T7 显式续做仍建新轮并接 Todo 原链，C6 压缩重开可见且下一轮采样使用新投影", async function continuesAndCompacts() {
  const root = process.cwd();
  const ports = createMemoryPorts(root);
  ports.credentialStore.resolve = async function offline() { return { apiKey: "offline-only" }; };
  let samples: string[] = [];
  let wroteTodo = false;
  let compactCalls = 0;
  const sampler: ModelSampler = { async sample(messages) {
    const text = messages.flatMap(function blocks(message) { return message.content.flatMap(function text(block) { return block.type === "text" ? [block.text] : []; }); }).join("\n");
    samples.push(text);
    if (text.includes("你是 Agent 上下文压缩器")) {
      compactCalls++;
      return { content: "FIXTURE_COMPACT_SUMMARY", toolCalls: [], reasoningSummary: "", finishReason: "stop" };
    }
    if (!wroteTodo) {
      wroteTodo = true;
      return { content: "", toolCalls: [{ id: "todo-first", name: "todo_write", input: { todos: [
        { content: "核对定向文件", activeForm: "正在核对定向文件", status: "in_progress" },
        { content: "登记结果", activeForm: "正在登记结果", status: "pending" },
      ] } }], reasoningSummary: "", finishReason: "tool_calls" };
    }
    return { content: "本轮结束，仍待核对定向文件。", toolCalls: [], reasoningSummary: "", finishReason: "stop" };
  } };
  /** 模拟 Web 宿主重开，继续使用同一存储，不重用会话对象或 TurnHost。 */
  function reopen() {
    const runtime = createAgentRuntime({ ports, defaultRunConfig: { workspaceRoot: root, workspaceTrusted: true,
      modelSampler: sampler, compactPolicy: { preserveRecentTurns: 1, targetTokens: 4000 },
      modelRef: { provider: "test", modelId: "gpt-6.1-sol" },
      providerSettings: { routes: { test: { id: "test", baseUrl: "http://127.0.0.1:1", credentialRef: { provider: "test", key: "fixture" }, apiProtocol: "openai-responses", compatibilityPreset: "openai", models: [{ id: "gpt-6.1-sol" }] } } },
    } });
    const turnHost = createWebTurnHost({ runtime, ports });
    return { runtime, turnHost };
  }
  let { runtime, turnHost } = reopen();
  const session = await runtime.sessions.create({ title: "p6-normal", persistenceMode: "durable" });
  const compositionRoot = {
    getRuntimePorts() { return ports; }, async prepareTurnContext() {},
    async resolveSelectedSkills() { return { skills: [], diagnostics: [], pinnedSkills: [] }; },
    createAttachmentInstruction() {}, createSelectedSkillsInstruction() {},
  } as unknown as WebWorkspaceContext["compositionRoot"];
  const params = { params: Promise.resolve({ id: session.id }) };
  /** 构造同一个作用域，调用生产处理器。 */
  async function request(body?: object) {
    const ctx = { workspaceRoot: root, workspaceId: "fixture", projectId: session.projectId, runtime, compositionRoot, turnHost } as WebWorkspaceContext;
    const response = await runWithWorkspaceRequestContext(ctx, function route() {
      const req = new Request("http://localhost/api/workspaces/fixture/sessions/" + session.id + (body ? "/messages" : ""), body ? {
        method: "POST", headers: { origin: "http://localhost", "Content-Type": "application/json" }, body: JSON.stringify(body),
      } : undefined);
      return body ? submit(req, params) : history(req, params);
    });
    return { status: response.status, body: await response.json() };
  }
  /** 每次直接提交等宿主完整落盘，保证下一步查看的是同一会话的历史事实。 */
  async function send(content: string, clientMessageId: string) {
    const result = await request({ content, clientMessageId });
    expect(result.status, JSON.stringify(result.body)).toBe(202);
    expect(await turnHost.waitSettled(result.body.turnId, 5000)).toBe(true);
    expect((await ports.turnStore.get(result.body.turnId))?.status).toBe("completed");
    return result.body.turnId as string;
  }
  const first = await send("先制定计划", "prompt-1");
  expect((await ports.transcriptStore.getEvents(session.id)).some(function hasTodo(e) { return e.turnId === first && e.event.type === "todo_updated"; })).toBe(true);
  const skipped = await request({ operation: "compact", turnId: first });
  expect(skipped.status).toBe(200);
  expect(skipped.body).toMatchObject({ outcome: "skipped", reason: "no_compactable_history" });
  expect(compactCalls).toBe(0);
  const count = samples.length;
  const next = await send("继续", "prompt-2");
  expect(next).not.toBe(first);
  expect((await ports.turnStore.get(next))?.todoChainId).toBe(first);
  expect(samples[count]).toContain("【Todo 快照】");
  expect(samples[count]).toContain("核对定向文件");
  const ordinary = await send("为什么这么安排？", "prompt-3");
  expect((await ports.turnStore.get(ordinary))?.todoChainId).toBe(ordinary);
  expect(samples.at(-1)).not.toContain("【Todo 快照】");
  const compacted = await request({ operation: "compact", turnId: ordinary });
  expect(compacted.status, JSON.stringify(compacted.body)).toBe(200);
  expect(compacted.body).toMatchObject({ outcome: "changed", preTokens: expect.any(Number), postTokens: expect.any(Number) });
  expect(compactCalls).toBe(1);
  ({ runtime, turnHost } = reopen());
  const replay = await request();
  expect(replay.status, JSON.stringify(replay.body)).toBe(200);
  const markers = replay.body.presentation.items.filter(function compact(i) { return i.kind === "context_notice" && i.trigger === "manual"; });
  expect(markers).toMatchObject([{ turnId: ordinary, tokens: { before: compacted.body.preTokens, after: compacted.body.postTokens } }]);
  samples = [];
  await send("继续读历史", "prompt-4");
  expect(samples[0]).toContain("FIXTURE_COMPACT_SUMMARY");
}, 20000);
