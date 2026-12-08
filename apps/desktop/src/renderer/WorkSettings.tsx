// Work 设置：按钮下原位小终端，预填精确命令并聚焦，回车开始，重试仍等待新的回车。
import { useEffect, useRef, useState } from "react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { Copy, Check } from "lucide-react";
import { FitAddon } from "@xterm/addon-fit";
import type { WorkInstallState } from "../shared/work/work-install-contract";
import { Button } from "./components/ui/button";
import { Card } from "./components/ui/card";
import "./WorkSettings.css";

/** 历史只缩短宿主打印的命令行，保留全部过程和错误；执行与复制仍使用完整原文。 */
export function workInstallOutput(output: string): string {
  return output.replace(/^\$ (.+)$/gm, function summarize(line, command: string) {
    const spec = /["'](@autopilot-agent\/desktop-work-plugin@[^"'\r\n]+)["']/.exec(command)?.[1];
    return spec ? `$ 安装 ${spec}（命令摘要）${line.endsWith("\r") ? "\r" : ""}` : line;
  });
}

/** 深浅终端色只读取本区域 token，不改变主终端或宿主主题。 */
function terminalTheme(element: HTMLElement): ITheme {
  const tokens = getComputedStyle(element), theme: ITheme = {};
  const colors = ["background", "foreground", "cursor", "cursorAccent", "selectionBackground", "selectionForeground", "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] as const;
  for (const color of colors) theme[color] = tokens.getPropertyValue(`--work-install-${color}`).trim();
  return theme;
}

/** 每次打开/重试只挂载一次 xterm；后续状态、输出和主题变化均更新原实例。 */
function WorkInstallTerminal({ state, execute, interrupt }: { state: WorkInstallState; execute(): void; interrupt(): void }) {
  const [expanded, setExpanded] = useState(function reducedMotion() { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; });
  const element = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const terminal = useRef<Terminal | undefined>(undefined);
  const current = useRef({ state, execute, interrupt });
  const rendered = useRef("");
  current.current = { state, execute, interrupt };

  /** 双 rAF 先提交折叠首帧；焦点仅在用户未转移到别处时交给新终端。 */
  function openTerminal() {
    if (!element.current || !section.current) return;
    const focusedBefore = document.activeElement;
    const font = document.fonts.check('14px "JetBrains Mono"') ? '"JetBrains Mono", "Cascadia Mono", Consolas, monospace' : '"Cascadia Mono", Consolas, monospace';
    const view = new Terminal({ cols: 80, rows: 14, convertEol: true, cursorBlink: true, fontSize: 14, lineHeight: 1.25, fontFamily: font, theme: terminalTheme(element.current) });
    const fit = new FitAddon(); view.loadAddon(fit); view.open(element.current); terminal.current = view;
    let fitFrame = 0, enterFrame = 0;
    /** 动画和宽度变化合并到一帧测量，保留用户向上阅读的位置。 */
    function resize() {
      cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(function measure() {
        if (!element.current?.clientWidth) return;
        const following = view.buffer.active.viewportY >= view.buffer.active.baseY;
        fit.fit(); if (following) view.scrollToBottom();
      });
    }
    const observer = new ResizeObserver(resize); observer.observe(section.current);
    /** 主题只换配色，不重开实例、展开动画或焦点。 */
    function appearance() { if (element.current) view.options.theme = terminalTheme(element.current); }
    const themeObserver = new MutationObserver(appearance); themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    view.onData(function input(data) {
      if (data === "\r" && current.current.state.status === "ready") { current.current = { ...current.current, state: { ...current.current.state, status: "installing" } }; current.current.execute(); }
      else if (data === "\x03") current.current.interrupt();
    });
    const firstFrame = requestAnimationFrame(function firstPaint() {
      enterFrame = requestAnimationFrame(function enter() {
        setExpanded(true); resize();
        if (document.activeElement === focusedBefore || element.current?.contains(document.activeElement)) view.focus();
      });
    });
    return function dispose() { cancelAnimationFrame(firstFrame); cancelAnimationFrame(enterFrame); cancelAnimationFrame(fitFrame); observer.disconnect(); themeObserver.disconnect(); terminal.current = undefined; view.dispose(); };
  }
  useEffect(openTerminal, []);

  /** 上方保留可复制的完整命令，终端预填就绪行及历史命令以准确包版本摘要显示。 */
  function updateTerminal() {
    const view = terminal.current;
    if (!view) return;
    const content = workInstallOutput(state.output) + (state.status === "ready" ? `\r\n› 已预填 @autopilot-agent/desktop-work-plugin@${state.version}\r\n› 按 Enter 执行上方完整命令。` : "");
    if (content === rendered.current) return;
    const position = view.buffer.active.viewportY, following = position >= view.buffer.active.baseY;
    const append = content.startsWith(rendered.current);
    if (!append) view.reset();
    view.write(append ? content.slice(rendered.current.length) : content, function written() { if (terminal.current === view && !following) view.scrollToLine(position); });
    rendered.current = content;
  }
  useEffect(updateTerminal, [state.output, state.status, state.version]);
  return <div className="work-install-expander" data-expanded={expanded}>
    <section ref={section} className="min-h-0 overflow-hidden rounded-xl border border-border bg-surface" aria-label="Work 安装过程">
      <p className="border-b border-border px-4 py-2 text-xs leading-5 text-muted">{state.status === "ready" ? "命令已预填，按 Enter 开始安装。" : "安装过程和历史输出保留在下方。"} Ctrl+C 可中断本次安装。</p>
      <div aria-label="Work 安装终端" className="work-install-terminal h-[280px] p-3" ref={element} />
    </section>
  </div>;
}

/** 安装过程使用实际 xterm，固定命令不能改写为其他 Shell 操作。 */
export function WorkSettings({updateRequest=0,consumed}:{updateRequest?:number;consumed?:()=>void}={}) {
  const [state, setState] = useState<WorkInstallState>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [later, setLater] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState("");
  /** 所有按钮复用安全错误反馈，不把 IPC 异常细节当作安装成功。 */
  async function action(operation: "checkUpdate" | "prepare" | "execute" | "interrupt" | "remove") {
    try { setError(""); const value = await window.autopilotDesktop.workPlugin[operation](); setState(value); if (operation === "prepare") { setAttempt(function next(value) { return value + 1; }); setLater(false); } }
    catch { setError("Work 操作失败，请重试。"); }
  }
  function menuRequest(){if(updateRequest){consumed?.();void action("checkUpdate");}}
  useEffect(menuRequest,[updateRequest]);
  /** 点击更新即确认执行已检查的精确版本。 */
  async function update(){
    try{setError("");const ready=await window.autopilotDesktop.workPlugin.prepare();
      if(ready.status!=="ready" || ready.version!==state?.updateVersion){setState(ready);setError("兼容版本发生变化，请重新核对。");return;}
      setState(await window.autopilotDesktop.workPlugin.execute());setLater(false);
    }catch{setError("更新 Work 失败，请重试。");}
  }
  /** 页面打开后持续读取主进程真实状态，切分类不终止安装或清空历史输出。 */
  function observe() {
    let active = true;
    /** 读取失败保留旧画面并提示连接状态。 */
    async function refresh() { try { const value = await window.autopilotDesktop.workPlugin.state(); if (active) setState(value); } catch { if (active) setError("Work 状态读取失败。"); } }
    void refresh(); const timer = setInterval(refresh, 250);
    return function dispose() { active = false; clearInterval(timer); };
  }
  useEffect(observe, []);
  const showTerminal = !!state && (!!state.command || !!state.output);
  const command = state?.command || state?.output.split("\r\n").reverse().find(function commandLine(line) { return line.startsWith("$ "); })?.slice(2) || "";
  /** 复用已有宿主剪贴板接口，复制原始完整命令而非终端摘要。 */
  async function copyCommand() { try { await window.autopilotDesktop.copyTerminalText(command); setCopiedCommand(command); } catch { setError("命令复制失败，请重试。"); } }
  /** 重启只请求现有统一退出流程，确认取消后仍能继续使用外壳。 */
  async function restart() { try { await window.autopilotDesktop.workPlugin.restart(); } catch { setError("重新启动失败，请稍后重试。"); } }
  return <Card className="space-y-4 p-6"><h2 className="font-semibold">Work 插件</h2><p className="text-xs leading-5 text-muted">{state?.development ? "本地开发候选 · 完整重启后加载安装的版本。" : "官方 npm 渠道 · 按当前 Desktop 选择最新兼容版本。"}</p>
    {state?.loadError && <p className="text-error" role="alert">{state.loadError}</p>}
    {error && <p className="text-error" role="alert">{error}</p>}
    <div className="flex flex-wrap items-center gap-3">
      {state && !["installed", "remove-pending", "installing", "ready"].includes(state.status) && <Button onClick={function prepare() { void action("prepare"); }}>{state.status === "failed" ? "重试" : "安装 Work"}</Button>}
      {state?.status==="installed" && <><Button onClick={function check(){void action("checkUpdate");}}>检查更新</Button>{state.updateVersion && (state.updateVersion===state.version ? <span role="status">已是最新兼容版本 · {state.version}</span> : <><span>当前 {state.version} · 最新兼容版本 {state.updateVersion}</span><Button onClick={update}>更新 Work</Button></>)}</>}
      {state?.status === "ready" && <span className="text-muted">等待终端回车</span>}
      {state?.status === "installing" && <><span role="status">正在安装…</span><Button variant="outline" onClick={function interrupt() { void action("interrupt"); }}>中断安装</Button></>}
      {state?.status === "failed" && <span className="text-error" role="status">安装或管理失败，输出已保留</span>}
      {state?.removable && !["installed", "installing", "remove-pending"].includes(state.status) && <Button variant="outline" onClick={function remove() { void action("remove"); setLater(false); }}>移除 Work</Button>}
      {state?.status === "installed" && <><span className="text-success" role="status">✓ {state.available && state.version === state.activeVersion ? "已启用" : "已安装，待重启启用"} · {state.version}</span><Button variant="outline" onClick={function remove() { void action("remove"); setLater(false); }}>移除 Work</Button></>}
      {state?.status === "remove-pending" && <span role="status">待重启移除 Work</span>}
    </div>
    {showTerminal && state && <div className="min-w-0">
      <p className="mb-2 break-all font-mono text-sm text-ink">@autopilot-agent/desktop-work-plugin{state.version && `@${state.version}`}</p>
      {command && <div className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-raised px-3 py-2">
        <code tabIndex={0} aria-label="完整安装命令" className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-sm leading-5 text-muted">{command}</code>
        <Button variant="ghost" size="icon" aria-label={copiedCommand === command ? "已复制完整命令" : "复制完整命令"} title="复制完整命令" onClick={copyCommand}>{copiedCommand === command ? <Check /> : <Copy />}</Button>
      </div>}
      <WorkInstallTerminal key={attempt} state={state} execute={function execute() { void action("execute"); }} interrupt={function interrupt() { void action("interrupt"); }} />
    </div>}
    {state && (state.status === "remove-pending" || state.status === "installed" && (!state.available || state.version !== state.activeVersion)) && <div className="flex items-center gap-3"><Button onClick={restart}>重新启动</Button><Button variant="ghost" onClick={function defer() { setLater(true); }}>稍后重启</Button>{later && <span className="text-xs text-muted">可继续使用，完整重启后生效。</span>}</div>}
    <p className="text-xs leading-5 text-muted">移除只清理此插件的安装文件和管理记录，重启后生效；工作区、会话和其他插件保留。</p>
  </Card>;
}
