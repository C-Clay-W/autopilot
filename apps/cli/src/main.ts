#!/usr/bin/env node
/**
 * agent CLI 的 Step 5.3 运行入口。
 *
 * 入口只负责 argv、Composition Root、Plain Controller 和进程生命周期的编排；
 * Session、Turn、审批、恢复和持久化规则全部委托给 Core Runtime。
 */

import { createCliSessionManager, type CliSessionManager } from "./tui/session-manager.js";
import { createDesktopStatus } from "./desktop-status.js";
import { executeBrowserCommand, getBrowserErrorCode } from "./browser-client.js";
import { startCliStartupLogo } from "./tui/brand/startup.js";
import { WEB_SEARCH_DATA_FLOW_NOTICE } from "@autopilot-agent/presentation";
import { createNodeUserSettingsService } from "@autopilot-agent/adapters";
import path from "node:path";
import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  AgentRuntimeError,
  ThreadServiceError,
  WorkspaceTrustError,
  type AgentRuntime,
  type Job,
  type JobView,
  type Project,
  type Session,
} from "@autopilot-agent/core";
import { createCliCompositionRoot, type CliCompositionRoot, type CreateCliCompositionRootOptions } from "./composition-root.js";
import { createCliController, type CliController, type CliControllerResult } from "./controller.js";
import { classifyCliError, CLI_THREAD_RECOVERY_HINT } from "./error-diagnostics.js";
import { parseArgv, parseSlashAction, renderHelp } from "./parser.js";
import { createPlainRenderer } from "./renderer.js";
import { CliThreadInputError, executeThreadCommand } from "./thread-commands.js";
import type { CliThreadHost } from "./thread-host.js";
import { formatCliTuiRecap, runCliTui, runCliTrustDialog } from "./tui.js";
import type { CliAction, CliCommand, CliExitCode, CliOutputFormat, CliParseResult, CliThreadCommand } from "./types.js";

/** CLI 主入口使用的最小输出/输入流接口。 */
export interface CliMainStreams {
  stdout: { write(chunk: string): void; isTTY?: boolean; columns?: number };
  stderr: { write(chunk: string): void; isTTY?: boolean };
  stdin?: (NodeJS.ReadableStream & { isTTY?: boolean });
}

/** CLI 可监听的进程信号来源；抽象后可测试且不会残留真实监听器。 */
export interface CliSignalSource {
  on(signal: "SIGINT" | "SIGTERM", listener: () => void): void;
  removeListener(signal: "SIGINT" | "SIGTERM", listener: () => void): void;
}

/** CLI 运行依赖；生产入口使用真实 Composition Root 和 process，测试可注入 double。 */
export interface CliMainDependencies {
  createCompositionRoot?: (options: CreateCliCompositionRootOptions) => CliCompositionRoot;
  signalSource?: CliSignalSource;
  forceExit?: (code: 130) => void;
  cwd?: string;
}

/** 将宿主信号映射为固定 CLI 退出码。 */
export function exitCodeForSignal(signal: "SIGINT" | "SIGTERM"): 130 | 143 {
  return signal === "SIGINT" ? 130 : 143;
}

/** 将控制器结果写入约定的 stdout/stderr 通道。 */
function writeControllerResult(result: CliControllerResult, streams: CliMainStreams): void {
  const target = result.kind === "error" || result.kind === "unavailable" ? streams.stderr : streams.stdout;
  for (const line of result.lines) target.write(`${line}\n`);
  if (result.lines.length === 0 && result.message) target.write(`${result.message}\n`);
}

/** 将 Runtime/Trust 异常收窄为不泄露绝对路径、凭据或原始输入的诊断。 */
function formatCliError(error: unknown): string {
  const browserCode = getBrowserErrorCode(error);
  if (browserCode) return browserCode;
  const classification = classifyCliError(error);
  if (classification.category === "config_directory") return classification.code;
  if (classification.category === "node_state") {
    const messages: Record<string, string> = {
      STATE_SCHEMA_VERSION_UNSUPPORTED: "状态数据来自不支持的版本，请更新程序后重试；现有数据已保留",
      STATE_SCHEMA_BUSY: "状态数据正在使用或升级，请停止其他运行实例后重试",
      STATE_SCHEMA_MIGRATION_FAILED: "状态升级未完成，原数据和恢复备份已保留，请停止其他运行实例后重试；仍失败请联系支持",
      STATE_SCHEMA_MIGRATION_MISSING: "缺少状态升级步骤，请更新程序后重试；现有数据已保留",
      STATE_SCHEMA_RECOVERY_REQUIRED: "状态需要恢复，原数据已保留，请停止其他运行实例后重试；仍失败请联系支持",
    };
    return `${classification.code}${Object.hasOwn(messages, classification.code) ? `: ${messages[classification.code]}` : ""}`;
  }
  if (error instanceof WorkspaceTrustError) return `WORKSPACE_TRUST_REQUIRED: ${error.status}`;
  if (error instanceof AgentRuntimeError && error.code === "THREAD_RECOVERY_REQUIRED") return `${error.code}: ${CLI_THREAD_RECOVERY_HINT}`;
  if (error instanceof AgentRuntimeError) return `${error.code}: ${sanitizeErrorMessage(error.message)}`;
  return "CLI_RUNTIME_ERROR";
}

/** 对错误摘要做长度和常见敏感字段脱敏。 */
function sanitizeErrorMessage(message: string): string {
  return message
    .slice(0, 500)
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|private|tmp|var|mnt|workspace|Volumes)\/)[^\s"'`]+/gu, "[path]")
    .replace(/\b(api[_-]?key|access[_-]?token|password|secret|dsn)\s*[:=]\s*[^\s,;]+/giu, "$1=[redacted]");
}

/** 输出管理命令的单行安全结果；保留 JSON 可解析性并统一遮蔽凭据和绝对路径。 */
function writeManagementResult(streams: CliMainStreams, value: unknown): void {
  const safe = sanitizeManagementValue(value);
  streams.stdout.write(`${typeof safe === "string" ? safe : JSON.stringify(safe)}\n`);
}

/** 在序列化前逐字段限制字符串并脱敏，保证长数组仍是完整有效 JSON。 */
function sanitizeManagementValue(value: unknown): unknown {
  if (typeof value === "string") return sanitizeManagementString(value);
  if (Array.isArray(value)) return value.map(sanitizeManagementValue);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(function sanitizeEntry(entry) {
      return [entry[0], sanitizeManagementValue(entry[1])];
    }));
  }
  return value;
}

/** 管理字段先做独立长度限制与二次脱敏，不截断已经序列化的 JSON。 */
function sanitizeManagementString(value: string): string {
  return value
    .slice(0, 16 * 1024)
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|private|tmp|var|mnt|workspace|Volumes)\/)[^\s"'`]+/gu, "[path]")
    .replace(/\b(api[_-]?key|access[_-]?token|password|secret|dsn)\s*[:=]\s*[^\s,;]+/giu, "$1=[redacted]");
}

/** 协作结果直接输出 JSON；内容已由 Core 做安全投影与限额，这里不改写正文。 */
function writeThreadResult(streams: CliMainStreams, value: unknown): void {
  streams.stdout.write(`${JSON.stringify(value)}\n`);
}

/** 读取全部 stdin；只在命令显式要求 --message-stdin 时调用，避免误吞交互输入。 */
async function readStdinText(streams: CliMainStreams): Promise<string> {
  const input = streams.stdin ?? process.stdin;
  let text = "";
  for await (const chunk of input as AsyncIterable<Buffer | string>) text += String(chunk);
  return text;
}

/** 将 Core 安全 JobView 补充独立命令所需身份，不读取命令、路径、PID 或 owner。 */
function summarizeJob(job: Job, view: JobView): Record<string, unknown> {
  return {
    id: job.id,
    sessionId: job.sessionId,
    turnId: job.turnId,
    ...view,
    snapshotKind: view.controlState === "owned" ? "live" : "stored",
  };
}

/** 通过 durable 身份定位 Job 后改走 Session 绑定 API，避免独立命令绕过 owner 与安全投影。 */
async function readIndependentJob(runtime: AgentRuntime, workspaceRoot: string, jobId: string) {
  const job = await runtime.jobs.get(jobId);
  if (!job || job.workspaceId !== workspaceRoot) throw new AgentRuntimeError("JOB_NOT_FOUND", "JOB_NOT_FOUND");
  const scoped = runtime.jobs.forSession({ workspaceId: workspaceRoot, sessionId: job.sessionId });
  return { job, scoped, read: await scoped.read({ jobId, waitMs: 0 }) };
}

/** 将 MCP 服务收口为身份、授权与执行隔离事实，绝不输出命令、参数、cwd 或环境变量。 */
function summarizeMcpServer(server: { serverName: string; approved: boolean; executionMode: "sandbox" | "host"; isolation: "sandboxed" | "unisolated" }): Record<string, unknown> {
  return { serverName: server.serverName, approved: server.approved, executionMode: server.executionMode, isolation: server.isolation };
}

/** 读取交互删除确认；非 TTY 调用方必须使用 --yes，避免 stdin 被误消费。 */
async function confirmSessionDelete(streams: CliMainStreams, session: Session): Promise<boolean> {
  const input = streams.stdin ?? process.stdin;
  if (streams.stdout.isTTY !== true || input.isTTY !== true) return false;
  streams.stdout.write(`delete session ${session.id} (${session.title ?? "untitled"})? [y/N] `);
  const inputInterface = readline.createInterface({ input, output: streams.stdout as NodeJS.WritableStream });
  try {
    const answer = await new Promise<string>(function readConfirmation(resolve) {
      inputInterface.question("", resolve);
    });
    return answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes";
  } finally {
    inputInterface.close();
  }
}

/** 显示 MCP 的最小安全授权摘要并读取一次显式确认；非 TTY 只能使用 --yes。 */
async function confirmMcpApproval(streams: CliMainStreams, server: { serverName: string }): Promise<boolean> {
  const input = streams.stdin ?? process.stdin;
  if (streams.stdout.isTTY !== true || input.isTTY !== true) return false;
  streams.stdout.write(`approve MCP server ${server.serverName} for this workspace? [y/N] `);
  const inputInterface = readline.createInterface({ input, output: streams.stdout as NodeJS.WritableStream });
  try {
    const answer = await new Promise<string>(function readConfirmation(resolve) { inputInterface.question("", resolve); });
    return answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes";
  } finally {
    inputInterface.close();
  }
}

/** 将 Doctor DTO 投影为稳定的纯文本行，不暴露路径、凭据和 Provider 正文。 */
function writeDoctorResult(streams: CliMainStreams, checks: Awaited<ReturnType<CliCompositionRoot["doctor"]>>): void {
  for (const check of checks) streams.stdout.write(`${check.status} ${check.name}: ${sanitizeErrorMessage(check.detail)}\n`);
}

/** 按 workspaceRoot 找到既有 Project，否则通过 Runtime 创建最小 Project。 */
async function ensureProject(runtime: AgentRuntime, workspaceRoot: string): Promise<Project> {
  const projects = await runtime.projects.list();
  const existing = projects.find(function findProject(project) { return project.workspaceRoot === workspaceRoot; });
  if (existing) return existing;
  return runtime.projects.create({ name: path.basename(workspaceRoot) || "project", workspaceRoot });
}

/** 读取指定 Session 或创建当前 Project 下的新 Session。 */
export async function ensureChatSession(runtime: AgentRuntime, project: Project, sessionId: string | undefined, environment: NodeJS.ProcessEnv = process.env): Promise<Session> {
  if (sessionId) {
    const session = await runtime.sessions.get(sessionId);
    if (!session) throw new AgentRuntimeError("SESSION_NOT_FOUND", `Session ${sessionId} 不存在`);
    if (session.projectId && session.projectId !== project.id) throw new AgentRuntimeError("INVALID_INPUT", "Session 不属于当前受信任 Project");
    return session;
  }
  const permission = environment.AUTOPILOT_DESKTOP_AP_PERMISSION;
  if (permission !== undefined && !["ask", "auto_approve", "full_access"].includes(permission)) throw new AgentRuntimeError("INVALID_INPUT", "Desktop 启动权限无效");
  return runtime.sessions.create({
    projectId: project.id,
    defaultRunConfig: { ...await createNodeUserSettingsService().readSessionDefaults(), ...(permission ? {permissionMode:permission as "ask" | "auto_approve" | "full_access"} : {}) },
    // 统一由Controller在首个有效交互时建立短标题，成功回答后沿Web范式更新。
    title: undefined,
  });
}

/** 读取指定或最近的可恢复 Session；没有可用 Session 时返回稳定错误。 */
async function selectResumeSession(runtime: AgentRuntime, project: Project, sessionId: string | undefined): Promise<Session> {
  if (sessionId) return ensureChatSession(runtime, project, sessionId);
  const sessions = (await runtime.sessions.list())
    .filter(function selectProjectSession(item) { return !item.projectId || item.projectId === project.id; })
    .sort(function sortRecent(left, right) { return right.updatedAt - left.updatedAt; });
  for (const session of sessions) {
    const state = await runtime.turns.getRecoverableState({ sessionId: session.id });
    if (state?.recoverable && (state.status === "awaiting_approval" || state.status === "interrupted_recoverable" || state.status === "limit_reached")) return session;
  }
  throw new AgentRuntimeError("INVALID_INPUT", "没有可恢复的 Turn；已完成或失败的 Turn 不能 resume");
}

/** 在一次 Runtime 操作期间注册并清理 SIGINT/SIGTERM，活动 turn 统一走 cancel。 */
async function runWithSignals(
  controller: CliController,
  operation: () => Promise<CliControllerResult>,
  signalSource: CliSignalSource,
): Promise<{ result: CliControllerResult; exitCode: CliExitCode }> {
  let signalExitCode: 130 | 143 | undefined;
  let cancellation: Promise<void> | undefined;

  /** 收到宿主信号时请求 Core 取消当前 turn。 */
  function handleSignal(signal: "SIGINT" | "SIGTERM"): void {
    signalExitCode = exitCodeForSignal(signal);
    cancellation = controller.dispatch({ type: "cancel_turn" }).then(function ignoreCancellationResult() { return undefined; }).catch(function ignoreCancellationError() { return undefined; });
  }

  function handleSigint(): void { handleSignal("SIGINT"); }
  function handleSigterm(): void { handleSignal("SIGTERM"); }

  signalSource.on("SIGINT", handleSigint);
  signalSource.on("SIGTERM", handleSigterm);
  try {
    const result = await operation();
    if (cancellation) await cancellation;
    return { result, exitCode: signalExitCode ?? result.exitCode };
  } finally {
    signalSource.removeListener("SIGINT", handleSigint);
    signalSource.removeListener("SIGTERM", handleSigterm);
  }
}

/** 将一行输入映射为安全 Action，并运行 Plain Controller。 */
async function runInputLoop(
  controller: CliController,
  format: CliOutputFormat,
  streams: CliMainStreams,
  signalSource: CliSignalSource,
  showPrompt = format !== "jsonl",
  openController?: (sessionId:string)=>Promise<CliController>,
): Promise<CliExitCode> {
  const input = streams.stdin ?? process.stdin;
  const inputInterface = readline.createInterface({ input, crlfDelay: Infinity });
  let requestedExitCode: 130 | 143 | undefined;
  let cancellation: Promise<void> | undefined;
  const closeInput = function closeInput(): void { inputInterface.close(); };

  /** 输入信号统一取消活动 turn，并关闭 EOF 读取器。 */
  function handleSignal(signal: "SIGINT" | "SIGTERM"): void {
    requestedExitCode = exitCodeForSignal(signal);
    cancellation = controller.dispatch({ type: "cancel_turn" }).then(function ignoreCancellationResult() { return undefined; }).catch(function ignoreCancellationError() { return undefined; });
    closeInput();
  }

  function handleSigint(): void { handleSignal("SIGINT"); }
  function handleSigterm(): void { handleSignal("SIGTERM"); }
  signalSource.on("SIGINT", handleSigint);
  signalSource.on("SIGTERM", handleSigterm);

  let lastExitCode: CliExitCode = 0;
  try {
    if (showPrompt) streams.stdout.write("> ");
    for await (const rawLine of inputInterface) {
      if (requestedExitCode) break;
      const parsed = parseSlashAction(String(rawLine));
      if (parsed.kind === "error") {
        streams.stderr.write(`${parsed.message}\n`);
        lastExitCode = 2;
        if (showPrompt) streams.stdout.write("> ");
        continue;
      }
      let result:CliControllerResult;
      try{result=await controller.dispatch(parsed.action);}
      catch(error){
        if((error as {code?:string}).code!=="MODEL_NOT_FOUND" && (error as {code?:string}).code!=="MODEL_NOT_SUPPORTED")throw error;
        streams.stderr.write("模型不可用，请用 /model 重新选择后发送。\n");
        lastExitCode=2;
        if(showPrompt)streams.stdout.write("> ");
        continue;
      }
      writeControllerResult(result, streams);
      if(result.forkReceipt && openController)controller=await openController(result.forkReceipt.sessionId);
      lastExitCode = result.exitCode;
      if (result.kind === "exit") break;
      if (showPrompt) streams.stdout.write("> ");
    }
    if (cancellation) await cancellation;
    return requestedExitCode ?? lastExitCode;
  } finally {
    inputInterface.close();
    signalSource.removeListener("SIGINT", handleSigint);
    signalSource.removeListener("SIGTERM", handleSigterm);
  }
}

/**
 * 执行协作薄命令。
 *
 * 只绑定当前 Project 并复用 Runtime 的同一份 Ports；不启动常驻 Runner，
 * 因此回执只表示消息已接受，执行仍取决于是否有在线宿主。
 */
async function executeThreadInvocation(
  command: CliThreadCommand,
  root: CliCompositionRoot,
  runtime: AgentRuntime,
  workspaceRoot: string,
  streams: CliMainStreams,
  signalSource: CliSignalSource,
): Promise<CliExitCode> {
  // 协作组绑定到已存在的 Project；读取命令不为查询新建 Project。
  const project = (await runtime.projects.list()).find(function matchWorkspace(item) { return item.workspaceRoot === workspaceRoot; });
  if (!project) {
    streams.stderr.write("THREADS_UNAVAILABLE: 当前工作区尚未建立 Project\n");
    return 1;
  }
  root.bindThreadsProject(project.id);
  const threads = root.createHumanThreads();
  const controller = new AbortController();
  let requestedExitCode: 130 | 143 | undefined;

  /** 中断只结束本地观察或等待，不向任何目标提交取消。 */
  function handleSignal(signal: "SIGINT" | "SIGTERM"): void {
    requestedExitCode = exitCodeForSignal(signal);
    controller.abort();
  }
  function handleSigint(): void { handleSignal("SIGINT"); }
  function handleSigterm(): void { handleSignal("SIGTERM"); }

  signalSource.on("SIGINT", handleSigint);
  signalSource.on("SIGTERM", handleSigterm);
  try {
    const executed = await executeThreadCommand(command, {
      threads,
      readFile: function readFile(file) { return fs.promises.readFile(file, "utf8"); },
      readStdin: function readStdin() { return readStdinText(streams); },
      write: function write(line) { streams.stdout.write(`${line}\n`); },
      signal: controller.signal,
    });
    if (executed.result !== undefined) writeThreadResult(streams, executed.result);
    return requestedExitCode ?? executed.exitCode;
  } catch (error) {
    if (error instanceof CliThreadInputError) {
      streams.stderr.write(`${error.message}\n`);
      return 2;
    }
    if (error instanceof ThreadServiceError) {
      // 参数类错误按 usage 退出码，其余按运行期失败；错误码本身足以定位，不回显路径。
      streams.stderr.write(`${error.code}\n`);
      return error.code === "INVALID_INPUT" || error.code === "MODEL_NOT_FOUND" ? 2 : 1;
    }
    throw error;
  } finally {
    signalSource.removeListener("SIGINT", handleSigint);
    signalSource.removeListener("SIGTERM", handleSigterm);
  }
}

/** 执行已经通过 parser 校验的 CLI 命令。 */
async function executeInvocation(
  invocation: Extract<CliParseResult, { kind: "command" }>['invocation'],
  streams: CliMainStreams,
  dependencies: CliMainDependencies,
  desktopStatus?: ReturnType<typeof createDesktopStatus>,
): Promise<CliExitCode> {
  const command = invocation.command;
  if (command.type === "browser") {
    const abort = new AbortController(); const signals = dependencies.signalSource ?? process;
    /** 命令退出只取消此动作，不自动重试或执行其他Runtime任务。 */
    function cancel() { abort.abort(); }
    signals.on("SIGINT", cancel); signals.on("SIGTERM", cancel);
    try { writeManagementResult(streams, await executeBrowserCommand(command.operation, command.permit, abort.signal)); return 0; }
    finally { signals.removeListener("SIGINT", cancel); signals.removeListener("SIGTERM", cancel); }
  }
  const workspaceRoot = invocation.host.workspaceRoot ?? (command.type === "project_open" ? command.path : undefined);
  const rootFactory = dependencies.createCompositionRoot ?? createCliCompositionRoot;
  const root = rootFactory({
    stateRoot: invocation.host.stateRoot,
    trustRoot: invocation.host.trustRoot,
    workspaceRoot,
    cwd: dependencies.cwd ?? process.cwd(),
  });
  root.ensureUserConfigDirectory();
  const signalSource = dependencies.signalSource ?? process;
  const input = streams.stdin ?? process.stdin;
  const hasTty = streams.stdout.isTTY === true && (streams.stdin?.isTTY ?? process.stdin.isTTY) === true;

  // Registry 只管理宿主级索引，不需要也不允许为 list/remove 建立 Runtime 或读取工作区配置。
  if (command.type === "project_list") {
    const entries = root.listWorkspaceRegistry().map(function toProjectListEntry(entry) {
      return { workspaceId: entry.workspaceId, displayName: entry.displayName, lastOpenedAt: entry.lastOpenedAt, available: fs.existsSync(entry.workspaceRoot) };
    }).sort(function sortRecent(left, right) { return right.lastOpenedAt - left.lastOpenedAt; });
    writeManagementResult(streams, entries);
    return 0;
  }
  if (command.type === "project_remove") {
    if (!root.removeWorkspaceRegistry(command.workspaceId)) {
      streams.stderr.write("WORKSPACE_REGISTRY_ENTRY_NOT_FOUND\n");
      return 1;
    }
    writeManagementResult(streams, `project registry removed: ${command.workspaceId}; source files, sessions, and trust were not deleted`);
    return 0;
  }

  // Trust 引导：先解析 canonical 工作区并读取信任状态；未信任时不创建 Runtime/Project/Session。
  const trust = await root.resolveTrust();
  if (command.type === "doctor") {
    writeDoctorResult(streams, await root.doctor(trust.workspaceRoot, command.connectivity));
    return 0;
  }
  if (command.type === "sandbox_status") {
    writeManagementResult(streams, await root.sandboxStatus(trust.workspaceRoot));
    return 0;
  }
  if (command.type === "trust_status") {
    writeManagementResult(streams, { status: trust.trustEntry.status });
    return 0;
  }
  if (command.type === "trust_revoke") {
    const revoked = await root.revokeTrust(trust.workspaceRoot);
    writeManagementResult(streams, `trust revoked: ${revoked.status}; future capability, Runtime, and Provider initialization is blocked`);
    return 0;
  }
  if (command.type === "project_current") {
    writeManagementResult(streams, { workspaceId: root.listWorkspaceRegistry().find(function isCurrent(entry) { return entry.workspaceRoot === trust.workspaceRoot; })?.workspaceId, trust: trust.trustEntry.status });
    return 0;
  }
  if (command.type === "config_show" || command.type === "config_get" || command.type === "config_set") {
    if (command.scope !== "user" && trust.trustEntry.status !== "trusted") {
      streams.stderr.write(`WORKSPACE_TRUST_REQUIRED: ${trust.trustEntry.status}\n`);
      return 1;
    }
    if (command.type === "config_show") writeManagementResult(streams, root.showConfig(command.scope, trust.workspaceRoot));
    if (command.type === "config_get") writeManagementResult(streams, { key: command.key, value: root.getConfig(command.scope, command.key, trust.workspaceRoot) });
    if (command.type === "config_set") writeManagementResult(streams, root.setConfig(command.scope, command.key, command.value, trust.workspaceRoot));
    return 0;
  }
  if (trust.trustEntry.status !== "trusted") {
    const interactive = (command.type === "project_open" || ("output" in command && command.output === "interactive")) && hasTty;
    if (!interactive) {
      streams.stderr.write(`WORKSPACE_TRUST_REQUIRED: ${trust.trustEntry.status}\n`);
      return 1;
    }
    const decision = await runCliTrustDialog({
      workspaceRoot: trust.workspaceRoot,
      streams: { stdout: streams.stdout, stdin: input as NodeJS.ReadStream },
      signalSource,
      env: process.env,
    });
    if (decision !== "granted") return 0;
    await root.grantTrust(trust.workspaceRoot);
    const confirmed = await root.getTrustStatus(trust.workspaceRoot);
    if (confirmed.status !== "trusted") {
      streams.stderr.write(`WORKSPACE_TRUST_REQUIRED: ${confirmed.status}\n`);
      return 1;
    }
  }
  root.ensureProjectAutopilotDirectory(trust.workspaceRoot);

  if (command.type === "sandbox_setup") {
    // Windows provision 属于系统级变更；UAC 结果经脱敏能力报告返回，不做自动重试。
    writeManagementResult(streams, await root.sandboxSetup(trust.workspaceRoot));
    return 0;
  }

  if (command.type === "mcp_list" || command.type === "mcp_approve" || command.type === "mcp_revoke") {
    const servers = await root.listMcp(trust.workspaceRoot);
    if (command.type === "mcp_list") {
      writeManagementResult(streams, servers.map(summarizeMcpServer));
      return 0;
    }
    const server = servers.find(function matchServer(item) { return item.serverName === command.serverName; });
    if (!server) throw new AgentRuntimeError("INVALID_INPUT", "MCP_SERVER_NOT_FOUND");
    if (command.type === "mcp_approve") {
      if (server.executionMode === "host") {
        streams.stderr.write("WARNING: MCP server will run directly on the host without OS sandbox isolation.\n");
      }
      const confirmed = command.yes || await confirmMcpApproval(streams, server);
      if (!confirmed) {
        streams.stderr.write("MCP_APPROVAL_CONFIRMATION_REQUIRED\n");
        return 1;
      }
      writeManagementResult(streams, { serverName: (await root.approveMcp(trust.workspaceRoot, server.serverName)).serverName, approved: true, executionMode: server.executionMode, isolation: server.isolation });
      return 0;
    }
    writeManagementResult(streams, { serverName: server.serverName, approved: false, revoked: await root.revokeMcp(trust.workspaceRoot, server.serverName) });
    return 0;
  }

  const startup = (command.type === "chat" || command.type === "resume") && command.output === "interactive" && hasTty
    ? startCliStartupLogo(streams.stdout, input as NodeJS.ReadStream)
    : undefined;
  let runtime: AgentRuntime;
  try {
    runtime = await root.createRuntime(trust.workspaceRoot);
  } catch (error) {
    startup?.dispose();
    throw error;
  }
  let threadHost: CliThreadHost | undefined;
  let sessionManager: CliSessionManager | undefined;
  let finalRecap:{recap:import("./tui.js").CliTuiRecap;turnId?:string}|undefined;
  try {

  if (command.type === "thread") {
    return await executeThreadInvocation(command.command, root, runtime, trust.workspaceRoot, streams, signalSource);
  }

  if (command.type === "job_list" || command.type === "job_show" || command.type === "job_output" || command.type === "job_kill") {
    if (command.type === "job_list") {
      const jobs = await runtime.jobs.list(trust.workspaceRoot);
      const summaries = await Promise.all(jobs.map(async function summarizeIndependentJob(job) {
        const scoped = runtime.jobs.forSession({ workspaceId: trust.workspaceRoot, sessionId: job.sessionId });
        const read = await scoped.read({ jobId: job.id, waitMs: 0 });
        return summarizeJob(job, read.job);
      }));
      writeManagementResult(streams, summaries);
      return 0;
    }
    const found = await readIndependentJob(runtime, trust.workspaceRoot, command.jobId);
    if (command.type === "job_kill") {
      const stopped = await found.scoped.stop({ jobId: command.jobId, source: "host" });
      writeManagementResult(streams, { job: summarizeJob(found.job, stopped) });
      return 0;
    }
    writeManagementResult(streams, command.type === "job_output"
      ? { job: summarizeJob(found.job, found.read.job), output: found.read.output, waitOutcome: found.read.waitOutcome }
      : { job: summarizeJob(found.job, found.read.job) });
    return 0;
  }

  if (command.type === "undo") {
    if (!command.yes) {
      streams.stderr.write("UNDO_CONFIRMATION_REQUIRED: use --yes after reviewing an interactive /undo preview\n");
      return 2;
    }
    const session = await runtime.sessions.get(command.sessionId);
    if (!session) throw new AgentRuntimeError("SESSION_NOT_FOUND", `Session ${command.sessionId} 不存在`);
    const preview = await runtime.undo.preview({ sessionId: session.id });
    if (preview.status !== "available") {
      streams.stderr.write(`UNDO_NOT_AVAILABLE: ${preview.reason ?? "UNKNOWN"}\n`);
      return 1;
    }
    const completed = await runtime.undo.execute({ sessionId: session.id, confirmed: true });
    writeManagementResult(streams, completed);
    return completed.status === "completed" ? 0 : 1;
  }

  if (command.type === "project_open") {
    const project = await ensureProject(runtime, trust.workspaceRoot);
    streams.stdout.write(`project ready: ${project.id}\n`);
    return 0;
  }

  if (command.type === "session_list" || command.type === "session_rename" || command.type === "session_delete") {
    const project = await ensureProject(runtime, trust.workspaceRoot);
    const sessions = (await runtime.sessions.list())
      .filter(function inCurrentProject(item) { return !item.projectId || item.projectId === project.id; })
      .sort(function sortRecent(left, right) { return right.updatedAt - left.updatedAt; });
    if (command.type === "session_list") {
      writeManagementResult(streams, sessions.map(function summarizeSession(session) {
        return { id: session.id, title: session.title ?? "", status: session.status, updatedAt: session.updatedAt };
      }));
      return 0;
    }
    const session = sessions.find(function findSession(item) { return item.id === command.sessionId; });
    if (!session) throw new AgentRuntimeError("SESSION_NOT_FOUND", `Session ${command.sessionId} 不存在或不属于当前 Project`);
    if (command.type === "session_rename") {
      const renamed = await runtime.sessions.rename(session.id, command.title);
      writeManagementResult(streams, { id: renamed.id, title: renamed.title, updatedAt: renamed.updatedAt });
      return 0;
    }
    const confirmed = command.yes || await confirmSessionDelete(streams, session);
    if (!confirmed) {
      streams.stderr.write("SESSION_DELETE_CONFIRMATION_REQUIRED: pass --yes in non-interactive mode\n");
      return 2;
    }
    const deleted = await runtime.sessions.delete(session.id);
    writeManagementResult(streams, { id: session.id, deleted });
    return 0;
  }

  if (command.type !== "chat" && command.type !== "resume") {
    throw new AgentRuntimeError("INVALID_INPUT", "不支持的 CLI 管理命令");
  }

  const configurationError = root.getStartupConfigurationError?.();
  if (configurationError) {
    startup?.dispose();
    streams.stderr.write(`${configurationError}\n`);
    return 1;
  }

  const project = await ensureProject(runtime, trust.workspaceRoot);
  // 协作范围按 Project 绑定；常驻宿主发现已启用组后才接管驱动，未启用时保持轻量复查。
  root.bindThreadsProject(project.id);
  threadHost = root.createThreadHost(runtime, function reportThreadHostError(error, continuation) { const classification = classifyCliError(error); streams.stderr.write(`THREAD_HOST_ERROR ${classification.category}/${classification.code}\n`); const diagnostic = continuation?.failureDiagnostic; const notice = diagnostic ? `会话 ${continuation.threadId} / Turn ${continuation.expectedTurnId} / 控制 ${continuation.controlId}：决定已保存但恢复失败（${diagnostic.category}/${diagnostic.code}，${diagnostic.stage}，已观察启动=${diagnostic.started}）` : `关联任务状态提交失败（${classification.category}/${classification.code}），请查看目标会话确认执行状态`; streams.stderr.write(`${notice}\n`); sessionManager?.selected().store.addNotice(notice); }, function observeDesktopExecution(input) { desktopStatus?.track(input.threadId); });
  if (!startup) threadHost.start();
  const session = command.type === "resume"
    ? await selectResumeSession(runtime, project, command.sessionId)
    : await ensureChatSession(runtime, project, command.sessionId);
  const renderer = command.output === "interactive" && hasTty
    ? { format: "text" as const, render: function renderTuiEvent(): string { return ""; } }
    : createPlainRenderer(command.output === "jsonl" ? "jsonl" : "text");
  const { saveSessionSelection }=createNodeUserSettingsService();
  let plainSessionId=session.id;
  /** 每个独立会话持有自己的 Controller、审批身份和输入。 */
  function openController(sessionId:string){return createCliController({
    saveSessionSelection,
    runtime,
    renderer,
    sessionId,
    workspaceRoot: trust.workspaceRoot,
    getRuntimeStatusDefaults: root.getRuntimeStatusDefaults,
    listSkills: root.listSkills,
    resolveSkill: root.resolveSkill,
    registerExecution: function registerExecution(input) { desktopStatus?.track(input.threadId); return threadHost!.registerExecution(input); },
  });}
  const controller=openController(session.id);
  const statusWorkspace = root.getDesktopStatusWorkspace?.();
  if (statusWorkspace) desktopStatus?.bind({
    workspace: statusWorkspace,
    selected: function selected() { return sessionManager?.selected().sessionId ?? plainSessionId; },
    entries: function entries() { return sessionManager?.entries() ?? [{ sessionId: plainSessionId, opened: true }]; },
    executions: function executions() { return threadHost?.listExecutions() ?? []; },
    read: function read(sessionId, signal) {
      const entry = sessionManager?.entries().find(function target(item) { return item.sessionId === sessionId; });
      if (entry?.executionView && !entry.controller.isExecuting?.() && Date.now() - (entry.executionViewReadAt ?? 0) < 750) return Promise.resolve({ status: entry.executionView.status, executionView: entry.executionView });
      return root.readSessionSummary(sessionId, signal);
    },
    recovery: function recovery(sessionId, turnId) { return runtime.turns.getRecoverableState({ sessionId, turnId }); },
  });

  const recoverable = command.type === "chat" && !command.prompt && (command.output !== "interactive" || !hasTty)
    ? await runtime.turns.getRecoverableState({ sessionId: session.id })
    : undefined;
  if (recoverable?.recoverable && recoverable.status === "awaiting_user_input") {
    const blocked = await controller.resume();
    writeControllerResult(blocked, streams);
    return blocked.exitCode;
  }

  if (command.output === "interactive" && hasTty) {
    const initial = command.type === "resume"
      ? { type: "resume" as const }
      : command.prompt
        ? { type: "start" as const, content: command.prompt }
        : undefined;
    sessionManager = createCliSessionManager({
      runtime, projectId: project.id, initialSession: session, initialController: controller,
      createController: function createForSession(sessionId) { return createCliController({ saveSessionSelection, runtime, renderer, sessionId, workspaceRoot: trust.workspaceRoot, getRuntimeStatusDefaults: root.getRuntimeStatusDefaults, listSkills: root.listSkills, resolveSkill: root.resolveSkill, registerExecution: function registerExecution(input) { desktopStatus?.track(input.threadId); return threadHost!.registerExecution(input); } }); },
      /** 通过既有人类只读目录查询创建/关联事实，分页不启动任何目标。 */
      readRelations: async function readRelations(sessionId, signal) {
        signal?.throwIfAborted();
        const threads = root.createHumanThreads();
        const { group } = await threads.groupOf({ protocolVersion: 1, threadId: sessionId });
        signal?.throwIfAborted();
        if (!group) return [];
        const items: import("./tui/session-manager.js").CliSessionRelation[] = [];
        let cursor: string | undefined;
        do {
          signal?.throwIfAborted();
          const page = await threads.list({ protocolVersion: 1, groupId: group.groupId, limit: 100, cursor });
          for (const item of page.items) {
            const parentThreadId = item.parentThreadId ?? (item.threadId === group.rootThreadId ? null : group.rootThreadId);
            if (parentThreadId !== sessionId) continue;
            signal?.throwIfAborted();
            const summary = await root.readSessionSummary(item.threadId, signal);
            if (summary) items.push({ threadId: item.threadId, parentThreadId, title: summary.title, status: summary.status, activeTurnId: summary.currentTurnId ?? summary.activeTurnId, executionView: summary.executionView });
          }
          cursor = page.nextCursor;
        } while (cursor);
        return items;
      },
      readDirectoryPage: function directory(input) { return root.readSessionDirectoryPage(project.id, input); },
      readSummary: root.readSessionSummary,
      readEventPage: root.readSessionEventPage,
    });
    await startup?.finish();
    threadHost.start();
    sessionManager.start();
    const tuiResult = await runCliTui({
      sessionManager,
      deferRecap:function defer(recap,turnId){finalRecap={recap,turnId};},
      controller,
      sessionId: session.id,
      workspaceRoot: trust.workspaceRoot,
      streams: {
        stdout: streams.stdout,
        stderr: streams.stderr,
        stdin: input as NodeJS.ReadStream,
      },
      signalSource,
      initial,
      closeWhenIdle: initial !== undefined,
      env: process.env,
      forceExit: dependencies.forceExit ?? function forceProcessExit(code): void { process.exit(code); },
    });
    return tuiResult.exitCode;
  }

  streams.stderr.write(`${WEB_SEARCH_DATA_FLOW_NOTICE}\n`);
  const effectiveOutput: CliOutputFormat = command.output === "interactive" ? "text" : command.output;
  /** 只向终端回放公开投影，切换目标后才能接受下一行。 */
  async function displayForkHistory(sessionId:string){
    let cursor:number|undefined;
    do{
      const page=await runtime.sessions.readForkHistory({sessionId,cursor,limit:100});
      for(const row of page.items){
        const text=effectiveOutput==="jsonl"?JSON.stringify({type:"fork_history",sessionId,message:row}):row.role+" > "+row.content.replace(/[\x00-\x08\x0b-\x1f\x7f]/gu," ");
        streams.stdout.write(text+"\n");
      }
      cursor=page.nextCursor;
    }while(cursor!==undefined);
  }
  async function openPlainFork(sessionId:string){
    const next=openController(sessionId);
    plainSessionId=sessionId;
    await displayForkHistory(sessionId);
    return next;
  }
  if(session.forkSource)await displayForkHistory(session.id);
  const showPlainPrompt = command.output !== "interactive" && effectiveOutput !== "jsonl";

  if (command.type === "chat" && command.prompt) {
    const executed = await runWithSignals(controller, function startPrompt() {
      return controller.dispatch({ type: "submit_prompt", content: command.prompt! });
    }, signalSource);
    writeControllerResult(executed.result, streams);
    if (executed.result.projection.status === "waiting_approval" && effectiveOutput !== "jsonl") {
      return runInputLoop(controller, effectiveOutput, streams, signalSource, showPlainPrompt, openPlainFork);
    }
    return executed.exitCode;
  }

  if (command.type === "chat") return runInputLoop(controller, effectiveOutput, streams, signalSource, showPlainPrompt, openPlainFork);

  const resumed = await runWithSignals(controller, function resumeTurn() {
    return controller.resume();
  }, signalSource);
  writeControllerResult(resumed.result, streams);
  if (resumed.result.projection.status === "waiting_approval" && effectiveOutput !== "jsonl") {
    return runInputLoop(controller, effectiveOutput, streams, signalSource, showPlainPrompt, openPlainFork);
  }
  return resumed.exitCode;
  } finally {
    startup?.dispose();
    const sessionsStopped = await sessionManager?.stop();
    const stopReport = await threadHost?.stop();
    if(finalRecap){
      const {recap,turnId}=finalRecap;
      const view=turnId?await runtime.turns.getExecutionState({sessionId:recap.sessionId,turnId}).catch(function unavailable(){return null;}):null;
      if(view?.turnId===turnId && view && view.execution!=="unconfirmed" && (view.result || view.waiting==="approval" || view.waiting==="user_input")){
        streams.stdout.write(formatCliTuiRecap({...recap,finalStatus:view.result ?? (view.waiting==="approval"?"waiting_approval":"waiting_user_input")}));
      }else if(!turnId && recap.finalStatus==="idle")streams.stdout.write(formatCliTuiRecap(recap));
      else streams.stdout.write("原会话 "+recap.sessionId+" · 停止结果待确认\n");
    }
    if(sessionsStopped && finalRecap){
      const waiting=sessionsStopped.waiting.filter(function other(id){return id!==finalRecap!.recap.sessionId;}).length;
      streams.stderr.write("其他会话等待审批或输入="+waiting+"\n");
    }
    if (sessionsStopped) streams.stderr.write(`宿主退出：确认停止=${sessionsStopped.stopped.length} 等待审批或输入=${sessionsStopped.waiting.length} 可恢复=${sessionsStopped.recoverable.length} 未确认=${sessionsStopped.unconfirmed.length}\n`);
    // 停机报告只陈述事实：取消与未确认项必须显式可见，不能写成目标已完成。
    if (stopReport) {
      streams.stderr.write(`thread runner stopped: cancelled=${stopReport.cancelledTurnIds.length} unconfirmed=${stopReport.unconfirmedTurnIds.length} waiting=${stopReport.waitingTurnIds?.length ?? 0} undelivered=${stopReport.pendingMessageIds?.length ?? 0} recoverable=${stopReport.recoverableTurnIds?.length ?? 0}\n`);
    }
    await desktopStatus?.flush();
    await runtime.shutdown?.();
  }
}

/** 执行 Step 5.3 CLI 入口并返回固定退出码。 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  streams: CliMainStreams = { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin },
  dependencies: CliMainDependencies = {},
): Promise<CliExitCode> {
  if (argv.length === 1 && argv[0] === "managed-attach") {
    const { runManagedAttach } = await import("./managed-attach.js");
    return runManagedAttach();
  }
  const parsed = parseArgv(argv);
  if (parsed.kind === "help") {
    streams.stdout.write(`${parsed.text}\n`);
    return 0;
  }
  if (parsed.kind === "error") {
    streams.stderr.write(`${parsed.message}\n\n${renderHelp()}\n`);
    return 2;
  }
  const desktopStatus = parsed.invocation.command.type === "chat" || parsed.invocation.command.type === "resume" ? createDesktopStatus() : undefined;
  try {
    return await executeInvocation(parsed.invocation, streams, dependencies, desktopStatus);
  } catch (error) {
    streams.stderr.write(`${formatCliError(error)}\n`);
    return 1;
  } finally { await desktopStatus?.stop(); }
}

// npm workspace 联接入口与直接入口统一真实路径，作为模块导入时仍不启动 CLI。
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])) {
  main().then(function finish(exitCode: CliExitCode) {
    process.exitCode = exitCode;
  });
}
