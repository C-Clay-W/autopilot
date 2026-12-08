/** 第五批会话跳转与同回合恢复的 Web 定向自检。 */
import { createElement, useEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { render } from "ink-testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { createPresentationState } from "@autopilot-agent/presentation";
import { createAgentRuntime, createMemoryPorts } from "@autopilot-agent/core";
import { HEAD } from "@/app/api/workspaces/[workspaceId]/sessions/[sessionId]/route";
import { readWorkSessionLink, verifyWorkSessionLink } from "@/app/chat/chat-navigation";
import MarkdownRenderer from "@/app/components/MarkdownRenderer";
import { WorkSessionActions } from "@/app/chat/components/work-session-actions";
import { SessionTaskProvider, useSessionTaskContext } from "@/app/chat/session-task-context";
import { useSessionConversation } from "@/app/chat/hooks/useSessionConversation";
import { useTurnRecoveryActions } from "@/app/chat/hooks/useTurnRecoveryActions";
import { WebWorkspaceHostError, type WebWorkspaceHost } from "@/lib/workspace-host/web-workspace-host";
import { setWebWorkspaceHostForTest } from "@/lib/workspace-host/web-workspace-server";

vi.mock("@/app/chat/components/Notice", function mockNotice() {
  return { useNotice: function notice() { return { error: vi.fn(), warning: vi.fn(), success: vi.fn() }; } };
});

afterEach(function restore() {
  vi.unstubAllGlobals();
  setWebWorkspaceHostForTest(undefined);
});

it("Work 正文识别现行与历史链接，外部网页沿用既有确认入口", async function readsWorkLinks() {
  const origin = "http://127.0.0.1:3140";
  expect(readWorkSessionLink("/chat?mode=work&workspaceId=p&sessionId=s", origin)).toEqual({ workspaceId: "p", sessionId: "s" });
  expect(readWorkSessionLink(origin + "/chat/?workspaceId=p&sessionId=s", origin)).toEqual({ workspaceId: "p", sessionId: "s" });
  expect(readWorkSessionLink("https://example.test/chat?mode=work&workspaceId=p&sessionId=s", origin)).toBeNull();
  expect(readWorkSessionLink("/chat?mode=chat&workspaceId=p&sessionId=s", origin)).toBeNull();
  expect(readWorkSessionLink("/chat?mode=work&workspaceId=p&sessionId=..", origin)?.sessionId).toBe("");
  expect(readWorkSessionLink("/chat?mode=work&workspaceId=p&sessionId=s&sessionId=t", origin)?.sessionId).toBe("");
  const markup = renderToStaticMarkup(<WorkSessionActions.Provider value={vi.fn()}>
    <MarkdownRenderer content={"[子会话](/chat?workspaceId=p&sessionId=s) [外部网页](https://example.test/chat?mode=work&workspaceId=p&sessionId=s)"} />
  </WorkSessionActions.Provider>);
  expect(markup).toMatch(/<button[^>]*>子会话<\/button>/);
  expect(markup).toMatch(/<a[^>]*aria-haspopup="dialog"[^>]*>外部网页/);
  const fetcher = vi.fn(async function validation() { return new Response(null, { status: 404 }); });
  vi.stubGlobal("fetch", fetcher);
  const signal = new AbortController().signal;
  expect(await verifyWorkSessionLink("/chat?workspaceId=p&sessionId=s", origin, signal)).toBeNull();
  expect(fetcher).toHaveBeenCalledExactlyOnceWith("/api/workspaces/p/sessions/s", { method: "HEAD", cache: "no-store", signal });
  expect(await verifyWorkSessionLink("/chat?mode=work&workspaceId=p", origin, signal)).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("目标检查走受信项目的真实会话归属门，始终只返回状态", async function validatesTarget() {
  const ports = createMemoryPorts();
  const runtime = createAgentRuntime({ ports });
  const a = await runtime.sessions.create({ title: "A" });
  const other = createAgentRuntime({ ports: createMemoryPorts("/fixture/other") });
  const b = await other.sessions.create({ title: "B" });
  await ports.sessionStore.save(b);
  const getContext = vi.fn(async function trusted(id: string) {
    if (id !== "fixture") throw new WebWorkspaceHostError("WORKSPACE_NOT_TRUSTED", "请先 Trust");
    return { projectId: a.projectId, runtime };
  });
  setWebWorkspaceHostForTest({ getContext } as unknown as WebWorkspaceHost);
  /** 按真实 Next Route 绑定参数，使用同一 HEAD 精确校验。 */
  function resolve(workspaceId: string, sessionId: string) {
    return HEAD(new Request("http://localhost/api/workspaces/fixture/sessions/s", { method: "HEAD" }), { params: Promise.resolve({ workspaceId, sessionId }) });
  }
  const own = await resolve("fixture", a.id);
  expect([own.status, await own.text(), own.headers.get("cache-control")]).toEqual([204, "", "no-store"]);
  expect((await resolve("fixture", b.id)).status).toBe(404);
  expect((await resolve("fixture", "missing")).status).toBe(404);
  expect((await resolve("untrusted", a.id)).status).toBe(403);
});

it("同一子 Turn 两次结束/恢复仍能接续原游标，短收尾后输入保持可用", async function observesResumedTurnTwice() {
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn(), setTimeout, clearTimeout });
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: "visible" });
  let status: "running" | "interrupted" | "completed" = "running";
  let seq = 5;
  let context!: ReturnType<typeof useSessionTaskContext>;
  let state!: ReturnType<typeof useSessionConversation>;
  const observed: string[] = [];
  /** 目录与 History 的一致夹具，序号仅按实际模拟的执行段更新。 */
  function session() {
    return { id: "child", title: "子会话", createdAt: 1, updatedAt: seq, status: "active" as const, runtimeStatus: status, activeTurnId: status === "running" ? "same-turn" : undefined };
  }
  vi.stubGlobal("fetch", vi.fn(async function respond(input: unknown, options?: RequestInit) {
    const url = String(input);
    if (url.includes("/stream?")) {
      observed.push(url);
      return new Response(new ReadableStream({ start(controller) { options?.signal?.addEventListener("abort", function close() { controller.close(); }, { once: true }); } }));
    }
    if (url === "/api/workspaces/fixture/sessions/child") return Response.json({
      meta: session(), execution: { turnId: "same-turn", execution: status === "running" ? "active" : "inactive" },
      presentation: { ...createPresentationState(), turnId: "same-turn", lastSeqByTurn: { "same-turn": seq } },
      messages: [{ id: "settled-answer", role: "assistant", turnId: "same-turn", content: "最终答复", createdAt: 1 }],
    });
    return Response.json({ sessions: [] });
  }));
  const noop = vi.fn();
  /** 复用生产 History 与观察 hook。 */
  function Probe() {
    context = useSessionTaskContext();
    useEffect(function seed() { context.manager.syncWorkspaceSessions("fixture", [session()]); }, []);
    state = useSessionConversation({ workspaceId: "fixture", sessionId: "child", isChat: false, active: true, notifyNewProgress: noop, setPinnedSkills: noop, setSelectedSkills: noop });
    useTurnRecoveryActions({ ...state, workspaceId: "fixture", sessionId: "child", isChat: false, canWrite: state.historyReady, textareaRef: { current: null } });
    return null;
  }
  const view = render(createElement(SessionTaskProvider, null, createElement(Probe)));
  try {
    await vi.waitFor(function firstSegment() { expect(observed).toEqual(["/api/workspaces/fixture/sessions/child/stream?turnId=same-turn&cursor=5"]); expect(state.loading).toBe(true); });
    status = "interrupted"; seq = 8;
    context.manager.syncWorkspaceSessions("fixture", [session()]);
    await vi.waitFor(function paused() { expect(state.activeTurnId).toBe(""); expect(state.historyReady).toBe(true); });
    status = "running"; seq = 13;
    context.manager.syncWorkspaceSessions("fixture", [session()]);
    await vi.waitFor(function secondSegment() { expect(observed.at(-1)).toBe("/api/workspaces/fixture/sessions/child/stream?turnId=same-turn&cursor=13"); expect(state.loading).toBe(true); });
    status = "completed"; seq = 20;
    context.manager.syncWorkspaceSessions("fixture", [session()]);
    await vi.waitFor(function writable() { expect(state.loading).toBe(false); expect(state.activeTurnId).toBe(""); });
    expect(state.historyReady).toBe(true);
    expect(state.readOnlyReason).toBeUndefined();
    expect(state.messages.filter(function same(message) { return message.turnId === "same-turn"; })).toHaveLength(1);
  } finally { view.unmount(); }
}, 8000);
