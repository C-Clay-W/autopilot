import { getTuiTurnItems } from "../src/tui/timeline/turn-items.js";
import { createCliSessionManager } from "../src/tui/session-manager.js";
import { runCliTui } from "../src/tui/run.js";
import { TuiInlineOutputOwner } from "../src/tui/inline-output.js";
import { createInitialCliProjection } from "../src/event-projector.js";
/** 首次自然语言任务后内联正文不能挤掉输入框和状态栏。 */
import { render } from "ink-testing-library";
import { it, expect, vi } from "vitest";
import { CliTuiApp } from "../src/tui/app.js";
import { createCliTuiStore } from "../src/tui/store.js";
import { createManagedCliController } from "../src/managed-controller.js";
import { render as renderInk } from "ink";
import { Terminal } from "@xterm/xterm";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createTuiRenderStdout } from "../src/tui/lifecycle.js";
import { getWindowsTuiResizeHost } from "../src/tui/render-mode.js";

/** 等待真实 Ink 布局完成。 */
async function frame() { await new Promise(function wait(resolve) { setTimeout(resolve, 60); }); }

it("Windows 缩放识别无标记的外部 TTY、WT 标签页和 Desktop", function selectsResizeHost() {
  expect(getWindowsTuiResizeHost(true, {}, "win32")).toBe("external");
  expect(getWindowsTuiResizeHost(true, { WT_SESSION: "fixture" }, "win32")).toBe("external");
  expect(getWindowsTuiResizeHost(true, { WT_SESSION: "fixture", TERM_PROGRAM: "autopilot-desktop" }, "win32")).toBe("desktop");
  expect(getWindowsTuiResizeHost(true, { TERM_PROGRAM: "vscode" }, "win32")).toBeUndefined();
  expect(getWindowsTuiResizeHost(false, {}, "win32")).toBeUndefined();
  expect(getWindowsTuiResizeHost(true, { WT_SESSION: "fixture" }, "linux")).toBeUndefined();
});

it("外部 Windows Terminal 拖动停稳后按最终宽度重放一次历史", function replaysSettledHistory() {
  const source = Object.assign(new EventEmitter(), { columns: 100, write: function write() {} });
  const output = createTuiRenderStdout(source, { columns: 100, rows: 30 }, true, undefined, true);
  const inkHeights: Array<number | undefined> = [];
  function observeLayout() { inkHeights.push(output.stdout.rows); }
  vi.useFakeTimers();
  try {
    output.stdout.on?.("resize", observeLayout);
    source.columns = 70;
    source.emit("resize");
    source.columns = 100;
    source.emit("resize");
    vi.advanceTimersByTime(200);
    expect(inkHeights).toEqual([0]);

    source.columns = 120;
    source.emit("resize");
    vi.advanceTimersByTime(200);
    expect(inkHeights).toEqual([0]);
    output.setSize({ columns: 120, rows: 40 });
    expect(inkHeights).toEqual([0, 0]);
    expect(output.stdout.rows).toBe(40);
  } finally {
    output.stdout.off?.("resize", observeLayout);
    vi.useRealTimers();
  }
});

it("内联长任务首次提交后保留输入框底边及状态栏", async function firstPrompt() {
  const store = createCliTuiStore();
  const controller = createManagedCliController(async function request(operation) {
    if (operation === "cli") return { model: "fixture-model", effort: "medium", permissionMode: "ask", workspaceRoot: "fixture" };
    return "补充已记录并交给同一主控。";
  }, function notice(text) { store.addNotice(text); });
  const view = render(<CliTuiApp availableColumns={100} availableRows={14} store={store} controller={controller} closeWhenIdle={false} useColor={false} screenReader={false} renderMode="inline" onResult={function result(value) { for (const line of value.lines) store.addNotice(line); }} onRequestInterrupt={function interrupt() {}} onRequestCancel={function cancel() {}} onEof={function eof() {}} onAppExit={function exit() {}} />);
  try {
    await frame();
    store.recordPrompt("请帮我做一个简洁好看的中文待办清单网页，电脑和手机上都方便使用。可以添加事项、勾选完成、删除事项，并按全部、未完成、已完成筛选，刷新页面后清单还在。".repeat(4));
    await frame();
    expect(view.lastFrame()).toContain("workspace: fixture");
    store.addNotice("补充已记录并交给同一主控。");
    await frame();
    expect(view.lastFrame()).toContain("workspace: fixture");
  } finally { view.unmount(); }
});

it("真实Ink光标输出在xterm上保留底栏", async function cursorOutput() {
  const store = createCliTuiStore();
  const controller = createManagedCliController(async function request(operation) {
    if (operation === "cli") return { model: "fixture-model", effort: "medium", permissionMode: "ask", workspaceRoot: "fixture" };
    return "补充已记录并交给同一主控。";
  }, function notice(text) { store.addNotice(text); });
  const terminal = new Terminal({ cols: 100, rows: 14, windowsMode: true, windowsPty: { backend: "conpty" } });
  const chunks: string[] = [];
  const source = Object.assign(new EventEmitter(), { columns: 100, rows: 14, isTTY: true, write: function write(chunk: string, callback?: () => void) { chunks.push(chunk); terminal.write(chunk.replace(/\n/g, "\r\n"), callback); return true; } });
  const output = createTuiRenderStdout(source, { columns: 100, rows: 14 }, true);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: function raw() {}, ref: function ref() {}, unref: function unref() {} });
  const instance = renderInk(<CliTuiApp terminalSizeSource={source} onTerminalSizeChange={output.setSize} store={store} controller={controller} closeWhenIdle={false} useColor={false} screenReader={false} renderMode="inline" reducedMotion onResult={function result(value) { for (const line of value.lines) store.addNotice(line); }} onRequestInterrupt={function interrupt() {}} onRequestCancel={function cancel() {}} onEof={function eof() {}} onAppExit={function exit() {}} />, { stdout: output.stdout as never, stdin: stdin as never, stderr: new PassThrough() as never, patchConsole: false, exitOnCtrlC: false, incrementalRendering: false });
  /** 读取终端物理屏幕，包含真实 ANSI 光标动作的影响。 */
  function screen() { return Array.from({ length: terminal.rows }, function line(_, index) { return terminal.buffer.active.getLine(terminal.buffer.active.viewportY + index)?.translateToString(true); }).join("\n"); }
  try {
    await frame(); await frame();
    store.recordPrompt("请帮我做一个简洁好看的中文待办清单网页，电脑和手机上都方便使用。可以添加事项、勾选完成、删除事项，并按全部、未完成、已完成筛选，刷新页面后清单还在。".repeat(4));
    await frame(); await frame();
    expect(screen()).toContain("workspace: fixture");
    store.addNotice("补充已记录并交给同一主控。");
    await frame(); await frame();
    expect(screen()).toContain("workspace: fixture");
  } finally { instance.unmount(); stdin.end(); terminal.dispose(); }
});

it("P131 正常屏回滚保留运行中原话和早期工具及追问顺序", async function cursorOutput() {
  const store = createCliTuiStore();
  const controller = createManagedCliController(async function request(operation) {
    if (operation === "cli") return { model: "fixture-model", effort: "medium", permissionMode: "ask", workspaceRoot: "fixture" };
    return "补充已记录并交给同一主控。";
  }, function notice(text) { store.addNotice(text); });
  const terminal = new Terminal({ cols: 100, rows: 14, windowsMode: true, windowsPty: { backend: "conpty" } });
  const other = createCliTuiStore();
  const source = Object.assign(new EventEmitter(), { columns: 100, rows: 14, isTTY: true, write: function write(chunk: string, callback?: () => void) { terminal.write(chunk.replace(/\n/g, "\r\n"), callback); return true; } });
  const output = createTuiRenderStdout(source, { columns: 100, rows: 14 }, true);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: function raw() {}, ref: function ref() {}, unref: function unref() {} });
  /** 用真实会话壳相同的 key 和 Static owner 切换选中的 store。 */
  function sessionView(key: string, target: typeof store) {
    return <TuiInlineOutputOwner><CliTuiApp key={key} inlineOutputKey={key} terminalSizeSource={source} onTerminalSizeChange={output.setSize} store={target} controller={controller} closeWhenIdle={false} useColor={false} screenReader={false} renderMode="inline" reducedMotion onResult={function result(value) { for (const line of value.lines) store.addNotice(line); }} onRequestInterrupt={function interrupt() {}} onRequestCancel={function cancel() {}} onEof={function eof() {}} onAppExit={function exit() {}} /></TuiInlineOutputOwner>;
  }
  const instance = renderInk(sessionView("A", store), { stdout: output.stdout as never, stdin: stdin as never, stderr: new PassThrough() as never, patchConsole: false, exitOnCtrlC: false, incrementalRendering: false });
  try {
    await frame(); await frame();
    const projection = { ...createInitialCliProjection(), turnId: "turn-a", status: "running" as const };
    store.recordPrompt("FIRST-PROMPT-ANCHOR");
    for (let seq = 1; seq <= 30; seq++) {
      store.acceptEvent({ type: "tool_started", seq, turnId: "turn-a", toolName: "edit_file", summary: "step-" + seq }, projection);
    }
    await frame(); await frame();
    /** 分页回滚读取真实 xterm 缓冲，包括视口之外的物理行。 */
    function history() {
      terminal.scrollToTop();
      const lines: string[] = [];
      for (let first = 0; first < terminal.buffer.active.length; first += terminal.rows) {
        terminal.scrollToLine(first);
        const end = Math.min(terminal.buffer.active.length, first + terminal.rows);
        for (let i = first; i < end; i++) {
          expect(i - terminal.buffer.active.viewportY).toBeLessThan(terminal.rows);
          lines.push(terminal.buffer.active.getLine(i)!.translateToString(true));
        }
      }
      return lines.join("\n");
    }
    expect(history().match(/FIRST-PROMPT-ANCHOR/g)).toHaveLength(1);
    expect(history().match(/step-1(?!\d)/g)).toHaveLength(1);
    other.recordPrompt("SESSION-B");
    instance.rerender(sessionView("B", other));
    await frame(); await frame();
    store.acceptEvent({ type: "tool_started", seq: 31, turnId: "turn-a", toolName: "edit_file", summary: "background-step" }, projection);
    instance.rerender(sessionView("A", store));
    await frame(); await frame();
    await vi.waitFor(function backgroundFrame() { expect(history()).toMatch(/FIRST-PROMPT-ANCHOR[\s\S]+step-1[\s\S]+background-step/); }, { timeout: 3000 });
    store.acceptEvent({ type: "status", seq: 32, turnId: "turn-a", status: "completed" }, { ...projection, status: "completed" });
    await frame(); await frame();
    for (const marker of ["FOLLOWUP-ANCHOR", "SECOND-FOLLOWUP"]) {
      store.recordPrompt(marker);
      const next = { ...projection, turnId: marker };
      store.acceptEvent({ type: "tool_started", seq: 1, turnId: marker, toolName: "edit_file", summary: marker + "-tool" }, next);
      await frame();
      store.acceptEvent({ type: "status", seq: 2, turnId: marker, status: "completed" }, { ...next, status: "completed" });
      await frame(); await frame();
    }
    expect(history().match(/FIRST-PROMPT-ANCHOR/g)).toHaveLength(1);
    expect(history().match(/step-1(?!\d)/g)).toHaveLength(1);
    expect(history()).toMatch(/FIRST-PROMPT-ANCHOR[\s\S]+background-step[\s\S]+FOLLOWUP-ANCHOR/);
  } finally { instance.unmount(); stdin.end(); terminal.dispose(); }
});

it("P131 真正切换会话时原生上滚只保留选中会话", async function isolatesNativeBuffer() {
  const controller = createManagedCliController(async function request() { return { model: "fixture", effort: "medium", workspaceRoot: "fixture", permissionMode: "ask" }; }, function notice() {});
  const sessions = ["A", "B"].map(function session(id) { return { id, title: id, projectId: "project", productMode: "work" }; });
  const manager = createCliSessionManager({ projectId: "project", initialController: controller, initialSession: sessions[0] as never,
    runtime: { sessions: { get: async function get(id: string) { return sessions.find(function same(s) { return s.id === id; }); } } } as never,
    createController: function create() { return createManagedCliController(async function request() { return { model: "fixture", effort: "medium", workspaceRoot: "fixture", permissionMode: "ask" }; }, function notice() {}); },
    readDirectoryPage: async function directory() { return { items: sessions }; },
    readEventPage: async function history() { return { items: [] }; } });
  const a = manager.selected().store;
  a.recordPrompt("ONLY-A-ORIGINAL", "history");
  const terminal = new Terminal({ cols: 96, rows: 18 });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: function raw() {}, ref: function ref() {}, unref: function unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 96, rows: 18, isTTY: true });
  stdout.on("data", function transfer(bytes) { terminal.write(String(bytes).replace(/\n/g, "\r\n")); });
  const signal = new EventEmitter();
  const task = runCliTui({ sessionManager: manager, controller, streams: { stdin: stdin as never, stdout, stderr: new PassThrough() }, signalSource: signal, closeWhenIdle: false, env: { REDUCED_MOTION: "1" } });
  /** 读取正常屏物理缓冲并移动真实滚动位置。 */
  function read() {
    terminal.scrollToTop();
    const rows = Array.from({ length: terminal.buffer.normal.length }, function row(_, i) { return terminal.buffer.normal.getLine(i)!.translateToString(true); });
    return rows.join("\n");
  }
  try {
    await vi.waitFor(function first() { expect(read()).toContain("ONLY-A-ORIGINAL"); });
    const turnId = "long-a";
    const text = Array.from({ length: 40 }, function line(_, i) { return "LONG-" + i + "  " + "readable ".repeat(10); }).join("\n\n") + "\n\nUNIQUE-END";
    const projection = { ...createInitialCliProjection(), status: "running" as const, turnId };
    const answer = { kind: "assistant_answer" as const, channel: "final" as const, turnId, stepId: "step", id: "answer:" + turnId, content: text };
    const cut = text.indexOf("LONG-20 ");
    projection.presentation = { ...projection.presentation, items: [{ ...answer, content: text.slice(0, cut) }] };
    a.acceptEvent({ type: "answer_delta", turnId, seq: 1, delta: text.slice(0, cut) }, projection);
    a.addPendingPrompt("A2-MID-ANSWER", { inputId: "a2", delivery: "steer" }, a.captureInputPosition());
    projection.presentation = { ...projection.presentation, items: [answer] };
    a.acceptEvent({ type: "answer_delta", turnId, seq: 2, delta: text.slice(cut) }, projection);
    a.acceptEvent({ type: "input_consumed", turnId, seq: 3, inputId: "a2", delivery: "steer" }, projection);
    const liveParts = getTuiTurnItems(projection.presentation, turnId, a.getSnapshot().liveEvents);
    expect(liveParts.flatMap(function parts(row) { return "content" in row ? [row.content] : []; })).toEqual([text.slice(0, cut), "A2-MID-ANSWER", text.slice(cut)]);
    await frame(); await frame();
    const process = { ...answer, channel: "process" as const, id: "process:" + turnId + ":0" };
    const edit = { kind: "tool_call" as const, id: "edit", callId: "edit", turnId, stepId: "editing", toolName: "edit_file", profileKey: "edit", category: "edit" as const, state: "completed" as const, titleKey: "tool.edit.completed", target: "middle.txt", diff: { text: "@@ -1 +1 @@\n-old\n+DIFF-ANCHOR" } };
    projection.presentation = { ...projection.presentation, items: [process, edit] };
    a.acceptEvent({ type: "tool_started", turnId, seq: 4, toolName: "edit_file", summary: "middle.txt" }, projection);
    await vi.waitFor(function beforeSwitch() { expect(read().match(/UNIQUE-END/g)).toHaveLength(1); expect(read()).toContain("DIFF-ANCHOR"); expect(read()).toMatch(/LONG-19 [\s\S]*A2-MID-ANSWER[\s\S]*LONG-20 /); });
    await manager.loadDirectory();
    await manager.select("B");
    manager.selected().store.recordPrompt("ONLY-B-FIRST", "history");
    a.recordPrompt("ONLY-A-BACKGROUND", "history");
    await vi.waitFor(function second() { expect(read()).toContain("ONLY-B-FIRST"); expect(read()).not.toMatch(/ONLY-A/); });
    await manager.select("A");
    await vi.waitFor(function restored() { expect(read()).toMatch(/ONLY-A-ORIGINAL[\s\S]*ONLY-A-BACKGROUND/); expect(read()).not.toContain("ONLY-B"); });
    await vi.waitFor(function rebuilt() { expect(read().match(/UNIQUE-END/g)).toHaveLength(1); expect(read()).toContain("DIFF-ANCHOR"); expect(read()).toMatch(/LONG-19 [\s\S]*A2-MID-ANSWER[\s\S]*LONG-20 /); });
    a.addPendingPrompt("A3-AFTER-DIFF", { inputId: "a3", delivery: "steer" }, a.captureInputPosition());
    await vi.waitFor(function afterFollowup() { expect(read()).toContain("A3-AFTER-DIFF"); expect(read().match(/UNIQUE-END/g)).toHaveLength(1); });
    a.acceptEvent({ type: "status", turnId, seq: 5, status: "completed" }, { ...projection, status: "completed" });
    await frame(); await frame();
    const archive = read();
    expect(archive).toMatch(/LONG-19 [\s\S]*A2-MID-ANSWER[\s\S]*LONG-20 [\s\S]*UNIQUE-END[\s\S]*DIFF-ANCHOR[\s\S]*A3-AFTER-DIFF/);
    expect(archive.match(/LONG-0 /g)).toHaveLength(1);
    expect(archive.match(/UNIQUE-END/g)).toHaveLength(1);

  } finally { signal.emit("SIGTERM"); await task; terminal.dispose(); }
});

it("P131 真正位于回答中间的引导保留前后两段", function retainsPartialAnswer() {
  const turnId = "turn";
  const answer = { kind: "assistant_answer" as const, channel: "process" as const, turnId, id: "process:turn:0", stepId: "step", content: "beforeafter" };
  const presentation = { ...createInitialCliProjection().presentation, items: [answer] };
  const items = getTuiTurnItems(presentation, turnId, [{
    type: "tui_input_consumed", seq: 0, turnId, inputId: "input", delivery: "steer", consumed: true,
    content: "steer", position: { turnId, eventCount: 1, items: [{ id: answer.id, answerLength: 6 }] },
  }]);
  expect(items.flatMap(function content(item) { return "content" in item ? [item.content] : []; })).toEqual(["before", "steer", "after"]);
});
