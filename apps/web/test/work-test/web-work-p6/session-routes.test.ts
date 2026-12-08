/** 第六批受信路由自检，使用真实 Core 和隔离文件，Work 归属以固定测试上下文注入。 */
import { mkdtemp, readFile, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createAgentRuntime, createMemoryPorts, type AgentRuntime, type ForkSnapshot, type RuntimePorts } from "@autopilot-agent/core";
import { POST as undo } from "@/app/api/workspaces/[workspaceId]/sessions/[sessionId]/undo/route";
import { GET as questions } from "@/app/api/workspaces/[workspaceId]/sessions/[sessionId]/questions/route";
import { GET as changes } from "@/app/api/workspaces/[workspaceId]/sessions/[sessionId]/changes/route";

import { withWebForkEdits, type WebForkWithEdits } from "@/lib/runtime-host/web-fork-edits";

const fixture = vi.hoisted(function context() { return { runtime: undefined as AgentRuntime | undefined, ports: undefined as RuntimePorts | undefined }; });
vi.mock("@/lib/workspace-host/workspace-session-route", function routeFixture() {
  return { async runWorkspaceSessionRoute(params, run) {
    const { sessionId } = await params;
    return run({ runtime: fixture.runtime, compositionRoot: { getRuntimePorts: function ports() { return fixture.ports; } } }, sessionId);
  } };
});

const host = "http://localhost:3100";
const scope = "/api/workspaces/workspace/sessions/";
/** 模拟 canonical 同源 JSON 入口。 */
function post(id: string, body: object, origin = host) {
  return undo(new Request(host + scope + id + "/undo", { method: "POST", headers: { origin, "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ workspaceId: "workspace", sessionId: id }) });
}

/** 文件账本使用真实快照，两个改动轮和一个纯答复轮在同一会话内。 */
it("D3 读取旧轮快照，D4 旧卡、取消、过期身份和冲突均不落盘", async function editsAndUndo() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "ap-web-p6-")));
  const file = path.join(root, "check.txt");
  const ports = createMemoryPorts(root);
  const runtime = createAgentRuntime({ ports, defaultRunConfig: { workspaceRoot: root, workspaceTrusted: true } });
  fixture.runtime = runtime;
  fixture.ports = ports;
  const session = await runtime.sessions.create({ persistenceMode: "durable" });
  const other = await runtime.sessions.create({ persistenceMode: "durable" });
  const id = session.id;
  try {
    for (const [turn, time] of [["first", 1], ["second", 2], ["chat-only", 3]] as const) {
      await ports.turnStore.save({ id: turn, sessionId: id, status: "completed", startedAt: time, completedAt: time, schemaVersion: 2,
        frozenRunConfig: { workspaceRoot: root, workspaceTrusted: true, workContextVersion: 1 } });
      await ports.transcriptStore.append(id, { sessionId: id, turnId: turn, seq: 1, timestamp: new Date(time * 1000).toISOString(),
        event: { type: "turn_completed", turnId: turn, checkpoint: { turnId: turn, status: "completed", stepCount: 1, messages: [], completedCallIds: [] } } });
    }
    await ports.checkpointStore.save(id, { turnId: "chat-only", status: "completed", stepCount: 1, messages: [], completedCallIds: [] });
    for (const [turn, before, after, time] of [["first", "start", "old", 10], ["second", "old", "new", 20]] as const) {
      const mutation = await ports.fileMutationStore.prepare({ sessionId: id, turnId: turn, toolCallId: "call-" + turn, path: "check.txt", operation: "edit",
        before: Buffer.from(before + "\n"), after: Buffer.from(after + "\n"), createdAt: time });
      await ports.fileMutationStore.save({ ...mutation, status: "applied" });
    }
    await writeFile(file, "new\n");
    /** 以浏览器真实参数读取指定轮，而不是工作树或最新回复。 */
    async function edited(turn: string) {
      const url = host + scope + id + "/changes?" + new URLSearchParams({ turn, edited: "1" });
      const result = await changes(new Request(url), { params: Promise.resolve({ workspaceId: "workspace", sessionId: id }) });
      return result.json();
    }
    const first = await edited("first");
    expect(first.files).toMatchObject([{ filePath: "check.txt", added: 1, removed: 1, diffText: expect.stringContaining("+old") }]);
    expect(first.files[0].diffText).not.toContain("+new");
    expect(await edited("chat-only")).toEqual({ files: [] });

    expect((await post(id, { operation: "preview" }, "https://other.invalid")).status).toBe(403);
    expect(await (await post(id, { operation: "preview", turnId: "first" })).json()).toMatchObject({ status: "unavailable", message: expect.stringContaining("最近") });
    expect(await (await post(id, { operation: "preview", turnId: "inherited-foreign-id" })).json()).toMatchObject({ status: "unavailable" });
    const preview = await (await post(id, { operation: "preview" })).json();
    expect(preview).toMatchObject({ status: "available", turnId: "second", files: ["check.txt"] });
    const decision = { turnId: preview.turnId, token: preview.token };
    expect(await (await post(other.id, { operation: "confirm", ...decision })).json()).toMatchObject({ status: "unavailable" });
    await post(id, { operation: "cancel", ...decision });
    expect(await (await post(id, { operation: "confirm", ...decision })).json()).toMatchObject({ status: "unavailable" });
    expect(await readFile(file, "utf8")).toBe("new\n");

    const checked = await (await post(id, { operation: "preview" })).json();
    await writeFile(file, "human edit\n");
    expect(await (await post(id, { operation: "confirm", turnId: checked.turnId, token: checked.token })).json()).toMatchObject({ status: "failed" });
    expect(await readFile(file, "utf8")).toBe("human edit\n");

    await writeFile(file, "new\n");
    const latest = await (await post(id, { operation: "preview" })).json();
    const confirmation = { operation: "confirm", turnId: latest.turnId, token: latest.token };
    const receipts = await Promise.all([post(id, confirmation), post(id, confirmation)]);
    expect((await Promise.all(receipts.map(function body(r) { return r.json(); }))).map(function state(r) { return r.status; }).sort()).toEqual(["completed", "unavailable"]);
    expect(await readFile(file, "utf8")).toBe("old\n");
    expect(await (await post(id, { operation: "preview", turnId: "second" })).json()).toMatchObject({ status: "unavailable", message: expect.stringContaining("已撤销") });
  } finally {
    await unlink(file).catch(function gone() {});
    await rmdir(root);
  }
});

it("T6 私有已答按会话、轮次、问题 ID 原样读取选项和补充", async function answers() {
  const ports = createMemoryPorts();
  fixture.ports = ports;
  const ids = { sessionId: "session-a", turnId: "turn-a", requestId: "request-a" };
  const now = "2026-12-03T04:00:00Z";
  await ports.userQuestionStore.saveRequest({ ...ids, request: { requestId: ids.requestId, questions: [] }, createdAt: now });
  await ports.userQuestionStore.saveAnswer({ ...ids, answer: { answers: [{ id: "q1", selected: ["甲"], custom: "补充原文" }, { id: "q2", selected: [], custom: "单独补充" }] }, answeredAt: now });
  /** 走正式 GET，仅把受信范围装配替换成夹具。 */
  async function get(sid: string, turnId: string, origin?: string) {
    return questions(new Request(host + scope + sid + "/questions?" + new URLSearchParams({ turn: turnId, request: ids.requestId }), { headers: origin ? { origin } : undefined }),
      { params: Promise.resolve({ workspaceId: "workspace", sessionId: sid }) });
  }
  const response = await get(ids.sessionId, ids.turnId);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ answers: [{ id: "q1", text: "甲；补充原文" }, { id: "q2", text: "单独补充" }] });
  expect(await (await get("another-session", ids.turnId)).json()).toEqual({ answers: [] });
  expect(await (await get(ids.sessionId, "another-turn")).json()).toEqual({ answers: [] });
  expect((await get(ids.sessionId, ids.turnId, "https://other.invalid")).status).toBe(403);
});

it("分叉冻结原轮的账本补丁，继续分叉不回查原轮文件", async function frozenFork() {
  const ports = withWebForkEdits(createMemoryPorts());
  const store = ports.sessionForkStore!;
  const source = { id: "source-message", turnId: "source-turn", role: "assistant" as const, content: "已写入", createdAt: 10 };
  const mutation = await ports.fileMutationStore.prepare({ sessionId: "parent", turnId: source.turnId, toolCallId: "write", path: "created.txt", operation: "create",
    before: null, after: Buffer.from("original\n"), createdAt: 10 });
  await ports.fileMutationStore.save({ ...mutation, status: "applied" });
  const child = { ...source, id: "child-message", turnId: "child-turn" };
  const snapshot: ForkSnapshot = { version: 1, sourceSessionId: "parent", sourceTurnId: source.turnId, atTurnId: child.turnId, title: "fork", history: [child], anchors: [], assets: [] };
  await store.write("child", snapshot, [source]);
  const first = await store.read("child") as WebForkWithEdits;
  expect(first.webEdits?.[child.id]).toMatchObject([{ filePath: "created.txt", added: 1, diffText: expect.stringContaining("+original") }]);
  const grandchild = { ...child, id: "grandchild-message", turnId: "grandchild-turn" };
  await store.write("grandchild", { ...snapshot, sourceSessionId: "child", sourceTurnId: child.turnId, atTurnId: grandchild.turnId, history: [grandchild] }, [child]);
  const second = await store.read("grandchild") as WebForkWithEdits;
  expect(second.webEdits?.[grandchild.id]).toEqual(first.webEdits?.[child.id]);
});
