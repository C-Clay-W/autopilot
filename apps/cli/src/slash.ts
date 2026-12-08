/** CLI 和 Desktop 普通会话共用的纯命令目录和参数解析。 */
import type { CliAction, CliActionParseResult, CliSlashCommand } from "./types.js";

/** 交互 TTY 可用的 slash 命令目录；只列出 parser 已真正支持的命令。 */
export const CLI_SLASH_COMMANDS: readonly CliSlashCommand[] = [
  { name: "/fork", usage: "/fork [turnId]", description: "从已完成回复分叉" },
  { name: "/attachments", usage: "/attachments [id]", description: "列出本会话附件，指定 ID 后随下一条消息发送" },
  { name: "/exit", usage: "/exit", description: "退出当前 CLI 会话" },
  { name: "/cancel", usage: "/cancel", description: "取消正在运行的 Turn" },
  { name: "/queue", usage: "/queue <prompt>", description: "把下一条 prompt 排队" },
  { name: "/compact", usage: "/compact", description: "压缩当前 Turn 上下文" },
  { name: "/context", usage: "/context [all]", description: "查看当前上下文用量（all 展开完整细节）" },
  { name: "/jobs", usage: "/jobs [show|output|stop <id>]", description: "管理当前 Session 的后台任务" },
  { name: "/model", usage: "/model [provider/model 或 model]", description: "查看或设置下一个 Turn 的模型" },
  { name: "/effort", usage: "/effort [档位]", description: "查看或设置下一个 Turn 的推理强度" },
  { name: "/skill", usage: "/skill [name]", description: "打开 Skill picker 或选择 Skill" },
  { name: "/permissions", usage: "/permissions [mode | grants | revoke <constraint>]", description: "查看/设置权限模式，或查看与撤销持久授权" },
  { name: "/approve", usage: "/approve <decision>", description: "提交当前工具审批决定" },
  { name: "/undo", usage: "/undo [confirm]", description: "预览并确认撤销当前会话最近一轮文件修改" },
];

/** 普通图形 Work 宿主共用 CLI 子集和四个会话入口。 */
export const WORK_SLASH_COMMANDS = [
  ...CLI_SLASH_COMMANDS.filter(function work(c){return c.name!=="/fork" && c.name!=="/attachments";}),
  {name:"/resume",usage:"/resume"}, {name:"/reasoning",usage:"/reasoning [档位]"},
  {name:"/sessions",usage:"/sessions"}, {name:"/history",usage:"/history"},
];

/** 返回当前 prompt 可用的 slash 命令建议；只有输入 `/` 或命令前缀时打开。 */
export function getSlashCommandSuggestions(input: string, directory = CLI_SLASH_COMMANDS): CliSlashCommand[] {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith("/") || /\s/u.test(trimmed)) return [];
  const query = trimmed.toLocaleLowerCase();
  return directory.filter(function matchSlashCommand(command) {
    return command.name.startsWith(query);
  });
}

/** 解析单行 slash command；普通文本不在此函数内改写。 */
export function parseSlashAction(input: string): CliActionParseResult {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) {
    if (!trimmed) return { kind: "error", message: "prompt 不能为空" };
    return { kind: "action", action: { type: "submit_prompt", content: trimmed } };
  }
  const parts = trimmed.slice(1).split(/\s+/u).filter(Boolean);
  const name = parts[0];
  if (!name) return { kind: "error", message: "slash command 不能为空" };
  if (name === "fork") return parts.length<=2 ? {kind:"action",action:{type:"fork_session",atTurnId:parts[1]}} : invalidSlashArguments(name);
  if (name === "attachments") return parts.length<=2 ? {kind:"action",action:{type:"session_attachments",id:parts[1]}} : invalidSlashArguments(name);
  if (name === "exit") return parts.length === 1 ? { kind: "action", action: { type: "exit" } } : invalidSlashArguments(name);
  if (name === "cancel") return parts.length === 1 ? { kind: "action", action: { type: "cancel_turn" } } : invalidSlashArguments(name);
  if (name === "queue") return parseQueuedPrompt(parts);
  if (name === "compact") return parts.length === 1 ? { kind: "action", action: { type: "compact" } } : invalidSlashArguments(name);
  if (name === "resume") return parts.length === 1 ? { kind: "action", action: { type: "resume" } } : { kind: "error", message: "/resume 不接受额外参数" };
  if (name === "context") {
    if (parts.length === 1) return { kind: "action", action: { type: "show_context", all: false } };
    if (parts.length === 2 && parts[1] === "all") return { kind: "action", action: { type: "show_context", all: true } };
    return { kind: "error", message: "/context 只接受可选 all 参数" };
  }
  if (name === "jobs") return parseJobsAction(parts);
  if (name === "model") return parseRunConfigAction("model", parts);
  if (name === "effort" || name === "reasoning") return parseRunConfigAction("effort", parts);
  if (name === "skill") {
    if (parts.length === 1) return { kind: "action", action: { type: "list_skills" } };
    if (parts.length !== 2) return { kind: "error", message: "/skill 最多接受一个 canonical Skill 名称" };
    return { kind: "action", action: { type: "select_skill", skill: parts[1] } };
  }
  if (name === "permissions") return parsePermissionsAction(parts);
  if (name === "approve") {
    if (parts.length !== 2 || !isApprovalDecision(parts[1])) {
      return { kind: "error", message: "/approve 需要 allow_once|allow_session|allow_workspace|deny" };
    }
    return { kind: "action", action: { type: "approve", decision: parts[1] } };
  }
  if (name === "undo") {
    if (parts.length === 1) return { kind: "action", action: { type: "undo_preview" } };
    if (parts.length === 2 && parts[1] === "confirm") return { kind: "action", action: { type: "undo_confirm" } };
    return { kind: "error", message: "/undo 只接受可选 confirm；请先 /undo 查看预览" };
  }
  return { kind: "error", message: `未知 slash command /${name}` };
}

/** 将 /jobs 的列表、详情、日志和停止操作解析为宿主管理 Action。 */
function parseJobsAction(parts: string[]): CliActionParseResult {
  if (parts.length === 1) return { kind: "action", action: { type: "list_jobs" } };
  if (parts.length !== 3) return { kind: "error", message: "/jobs 支持 show|output|stop <jobId>" };
  if (parts[1] === "show") return { kind: "action", action: { type: "show_job", jobId: parts[2] } };
  if (parts[1] === "output") return { kind: "action", action: { type: "read_job_output", jobId: parts[2] } };
  if (parts[1] === "stop") return { kind: "action", action: { type: "stop_job", jobId: parts[2] } };
  return { kind: "error", message: "/jobs 支持 show|output|stop <jobId>" };
}

/** 将 /queue <prompt> 解析为明确的 durable queue 投递，而不把命令文本交给模型。 */
function parseQueuedPrompt(parts: string[]): CliActionParseResult {
  const content = parts.slice(1).join(" ").trim();
  if (!content) return { kind: "error", message: "/queue 需要一条 prompt" };
  return { kind: "action", action: { type: "submit_prompt", content, delivery: "queue" } };
}

/** 检查 slash 审批决定是否属于固定宿主联合类型。 */
function isApprovalDecision(value: string): value is Extract<CliAction, { type: "approve" }>['decision'] {
  return value === "allow_once" || value === "allow_session" || value === "allow_workspace" || value === "deny";
}

/** 返回统一的 slash 参数错误。 */
function invalidSlashArguments(name: string): CliActionParseResult {
  return { kind: "error", message: `/${name} 不接受额外参数` };
}

/** 解析权限模式查询、Session 默认权限更新与持久授权查看/撤销（Talk-Plan1013 Stage 4）。 */
function parsePermissionsAction(parts: string[]): CliActionParseResult {
  if (parts.length === 1) return { kind: "action", action: { type: "open_permissions" } };
  if (parts.length === 2 && parts[1] === "grants") return { kind: "action", action: { type: "list_permission_grants" } };
  if (parts[1] === "revoke") {
    if (parts.length === 2) return { kind: "error", message: "/permissions revoke 需要从 /permissions grants 列表中复制的完整 constraint" };
    // constraint 由 ext-file:/path:/program: 前缀与路径组成，路径可含空格，按原样拼接且不再拆分。
    const constraint = parts.slice(2).join(" ").trim();
    return { kind: "action", action: { type: "revoke_permission_grant", constraint } };
  }
  if (parts.length !== 2 || !isPermissionMode(parts[1])) {
    return { kind: "error", message: "/permissions 需要 ask|auto_approve|full_access 或 grants | revoke <constraint>" };
  }
  return { kind: "action", action: { type: "set_permission_mode", mode: parts[1] } };
}

/** 检查 slash 命令是否属于 Core 的三态工具权限模式。 */
function isPermissionMode(value: string): value is "ask" | "auto_approve" | "full_access" {
  return value === "ask" || value === "auto_approve" || value === "full_access";
}

/** 将模型/effort 命令解析为 picker 查询或下一 Turn 的 Session 默认值更新。 */
function parseRunConfigAction(name: "model" | "effort", parts: string[]): CliActionParseResult {
  if (parts.length > 2) return { kind: "error", message: `/${name} 最多接受一个值` };
  if (name === "model") {
    if (!parts[1]) return { kind: "action", action: { type: "open_model_picker" } };
    const separator = parts[1].indexOf("/");
    if (separator > 0 && separator < parts[1].length - 1) {
      return { kind: "action", action: { type: "set_model", provider: parts[1].slice(0, separator), modelId: parts[1].slice(separator + 1) } };
    }
    return { kind: "action", action: { type: "set_model", modelId: parts[1] } };
  }
  return parts[1]
    ? { kind: "action", action: { type: "set_effort", effort: parts[1] } }
    : { kind: "action", action: { type: "open_effort_picker" } };
}
