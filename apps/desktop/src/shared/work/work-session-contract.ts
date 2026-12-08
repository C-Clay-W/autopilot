// 普通 Work 插件桥只传递会话标识、用户意图及公开展示字段。
import type { UserQuestionItem, UserQuestionAnswerItem, ToolApprovalDecision } from "@autopilot-agent/core";
import type {WorkDiffFile, GitScope, GitComparison, BranchDiff,DirectoryPage,FileTextResult} from "./work-file-types";
export type {WorkDiffFile, GitScope, GitComparison, BranchDiff} from "./work-file-types";
import {gitScopes} from "./work-file-types";
export {gitScopes};

export const WORK_CHANNEL = "desktop:work-session";
export const WORK_OBSERVE = "desktop:work-observe";
/** Work 右栏的会话键；缺会话沿用原工作区入口。 */
export function workPanelKey(folder:string,session?:string){return session?JSON.stringify([folder,session]):folder;}
export const WORK_FOLDERS_CHANGED="desktop:work-folders-changed";
export const WORK_CHANGED = "desktop:work-changed";
export const sessionPluginVersion = "0.5.0";
/** 会话分叉与已上传附件从 s7.24 起开放。 */
export function hasWorkFork(version?:string|null){return version===sessionPluginVersion || version==="0.3.0-s7.36" || version==="0.3.0-s7.35" || version==="0.3.0-s7.34" || version==="0.3.0-s7.33" || version==="0.3.0-s7.32" || version==="0.3.0-s7.31" || version==="0.3.0-s7.30" || version==="0.3.0-s7.29" || version==="0.3.0-s7.28" || version==="0.3.0-s7.26" || version==="0.3.0-s7.25" || version==="0.3.0-s7.24";}
/** 文件解析及回合撤销从 s7.20 起开放。 */
export function hasWorkFileCommands(version?:string|null){return hasWorkFork(version) || version==="0.3.0-s7.23" || version==="0.3.0-s7.21" || version==="0.3.0-s7.20";}
/** 支持文件桥的安装版本共用文件权限。 */
export function hasWorkFiles(version?:string|null){return hasWorkFileCommands(version) || version==="0.3.0-s7.19" || version==="0.3.0-s7.18";}
/** 有序编辑投递从 s7.12 开始。 */
export function hasOrderedInputs(version?:string|null){return version==="0.3.0-s7.12" || version==="0.3.0-s7.13" || version==="0.3.0-s7.14" || hasAnswerDetails(version);}
/** 这些精确版本支持已回答详情和结构化压缩回执。 */
export function hasAnswerDetails(version?:string|null){return hasWorkFiles(version) || version==="0.3.0-s7.17" || version==="0.3.0-s7.16" || version==="0.3.0-s7.15";}
/** s7.11 起支持会话权限设置。 */
export function hasWorkPermission(version?:string|null){return version==="0.3.0-s7.11" || hasOrderedInputs(version);}
/** s7.9 起共用按会话隔离的右栏协议。 */
export function hasWorkSessionPanels(version?:string|null){return version==="0.3.0-s7.9" || version==="0.3.0-s7.10" || hasWorkPermission(version);}
/** s7.4 起开放会话模型选择。 */
export function hasWorkModel(version?:string|null){return hasWorkSessionPanels(version) || version==="0.3.0-s7.8" || version==="0.3.0-s7.7" || version==="0.3.0-s7.6" || version==="0.3.0-s7.5" || version==="0.3.0-s7.4";}
export const WORK_DIRECTORY_DISPLAY="desktop:work-directory-display";
/** s7.2 起共享侧栏挂载与会话偏好操作。 */
export function hasWorkLayout(version?:string|null){return hasWorkModel(version) || version==="0.3.0-s7.3" || version==="0.3.0-s7.2";}
/** S7 系列安装版本共用能力协议。 */
export function hasWorkTools(version?:string|null){return hasWorkLayout(version) || version==="0.3.0-s7.1" || version==="0.3.0-s7.0";}
/** 历史安装继续加载原会话桥。 */
export function isSessionPlugin(version?: string | null) { return hasWorkTools(version) || version === "0.2.0-s6.0"; }
const legacyPermissions = ["workspace", "session", "turn", "interaction", "observe"];
const toolPermissions = [...legacyPermissions,"attachments","skills","inbox","jobs","threads","browser","diff"];
const permissionSettings = [...toolPermissions,"permission-settings"];
const commandPermissions = [...permissionSettings,"session-commands"];
const filePermissions = [...commandPermissions,"workspace-files"];
export const sessionPermissions = [...filePermissions,"reveal-workspace-file"];
/** 冷验按安装版本固定权限，已安装的旧会话包保留原权限表。 */
export function workPermissions(version:string){return hasWorkFork(version) || version==="0.3.0-s7.23" || version==="0.3.0-s7.21"?sessionPermissions:hasWorkFiles(version)?filePermissions:(hasAnswerDetails(version) || version==="0.3.0-s7.14" || version==="0.3.0-s7.13")?commandPermissions:hasWorkPermission(version)?permissionSettings:hasWorkTools(version)?toolPermissions:legacyPermissions;}
export interface WorkTurnIndicator {sessionId:string;turnId:string;phase:"success"|"failure"|"interrupted"|"limit_reached";unread:boolean}
export interface WorkFolder { workspaceId: string; displayName: string; runningSessions?:string[]; awaitingApproval?:string[]; awaitingAnswer?:string[]; turnIndicators?:WorkTurnIndicator[] }
export interface WorkChat { id: string; title: string; blank?:boolean }
import type {WorkLine,WorkSkillMention,WorkFileMention} from "./work-history-types";
export type {WorkLine,WorkSkillMention,WorkFileMention,WorkProcessItem} from "./work-history-types";
/** IPC 仅接受固定范围和 Git 返回的完整对象身份。 */
export function validComparison(value:unknown):value is GitComparison {
  if(!value || typeof value!=="object")return false;
  const v=value as Record<string,unknown>;
  return Object.keys(v).every(function allowed(k){return k==="scope";}) && gitScopes.some(function same(s){return s===v.scope;});
}
export interface WorkImage { name:string; mimeType:string; data:string }
export type Interaction =
  | { kind: "expired"; id:string; reissue:boolean }
  | { kind: "retry"; id: string }
  | { kind: "approval"; expiresAt?:string; projectBuild?:boolean; id: string; label: string; fields?:{name:string;value:string}[]; decisions: ToolApprovalDecision[] }
  | { kind: "question"; id: string; questions: UserQuestionItem[] };
export interface WorkView {
  usage?:import("@autopilot-agent/core").ContextUsageView | null;
  checkpointTurnId?:string;
  title: string;
  messages: WorkLine[];
  pinnedSkills?:string[];
  blocked?: string;
  turn?: { id: string; running: boolean; line: WorkLine; feedback?: string; interaction?: Interaction };
}
export interface WorkEffort { permissionMode?:import("../workspace").ApPermissionMode; model:string; provider?:string; models?:{provider:string;modelId:string;disabled:boolean}[]; value?:string; options:string[]; reason?:string }
export type WorkCommand =
  | {op:"listFiles";workspaceId:string;sessionId:string;path:string;offset:number}
  | {op:"readFile";workspaceId:string;sessionId:string;path:string}
  | {op:"revealFile";workspaceId:string;sessionId:string;path:string}
  | { op:"questionAnswers";workspaceId:string;sessionId:string;turnId:string;requestId:string }
  | { op:"resume";workspaceId:string;sessionId:string;turnId:string }
  | { op:"compact"; workspaceId:string;sessionId:string;turnId:string }
  | { op:"cliReport"; workspaceId:string;sessionId:string;content:string }
  | { op:"deleteChat"; workspaceId:string;sessionId:string }
  | { op:"effort"; workspaceId:string; sessionId:string }
  | { op:"setModel"; workspaceId:string;sessionId:string;provider:string;modelId:string }
  | { op:"setPermission"; workspaceId:string; sessionId:string; mode:import("../workspace").ApPermissionMode }
  | { op:"setEffort"; workspaceId:string; sessionId:string; effort:string }
  | { op:"rename"; workspaceId:string; sessionId:string; title:string }
  | { op: "folders" | "pick" | "leaveBrowser" }
  | { op: "chats" | "create" | "remove" ; workspaceId: string }
  | {op:"selectBrowser";workspaceId:string;sessionId?:string}
  | { op: "threadStatus" | "skills" | "jobs" | "enableThreads" | "inputs"; workspaceId:string; sessionId:string }
  | { op:"jobOutput";workspaceId:string;sessionId:string;id:string;stdoutCursor?:string;stderrCursor?:string }
  | { op: "stopJob" | "image" | "cancelInput" | "preview"; workspaceId:string; sessionId:string; id:string }
  | { op: "deliver"; workspaceId:string; sessionId:string; turnId:string; content:string; requestId:string; attachmentIds?:string[]; fileMentions?:WorkFileMention[]; images:WorkImage[]; skills:string[]; skillMentions?:WorkSkillMention[]; pinned?:string[]; delivery:"steer"|"queue" }
  | {op:"forkSession";workspaceId:string;sessionId:string;turnId:string;requestId:string}
  | {op:"listAttachments";workspaceId:string;sessionId:string}
  | { op: "open"; workspaceId: string; sessionId: string }
  | {op:"openLink"; workspaceId:string;sessionId:string;url:string}
  | { op: "send"; workspaceId: string; sessionId: string; content: string; requestId: string; attachmentIds?:string[]; fileMentions?:WorkFileMention[]; pinned?:string[]; images?:WorkImage[]; skillMentions?:WorkSkillMention[]; skills?:string[] }
  | { op:"cancelBranch"; workspaceId:string;requestId:string }
  | { op:"branch"; workspaceId:string;requestId?:string;fileKey?:string;comparison?:GitComparison }
  | { op:"undoPreview";workspaceId:string;sessionId:string;turnId:string }
  | { op:"undoConfirm";workspaceId:string;sessionId:string;turnId:string;token:string }
  | { op:"resolveFile";workspaceId:string;sessionId:string;path:string }
  | { op:"turnDiff"; workspaceId:string;sessionId:string;turnId:string }
  | { op:"resendInput"; workspaceId:string; sessionId:string; id:string; content:string }
  | { op: "stop"; workspaceId: string; sessionId: string; turnId: string; question?:true }
  | { op: "retry"; workspaceId: string; sessionId: string; turnId: string; interactionId: string }
  | { op: "approve"; workspaceId: string; sessionId: string; turnId: string; interactionId: string; decision: ToolApprovalDecision }
  | { op: "answer"; workspaceId: string; sessionId: string; turnId: string; interactionId: string; answers: UserQuestionAnswerItem[] };
export interface WorkResults {
  forkSession:{sessionId:string;sourceSessionId:string;atTurnId:string;title:string};listAttachments:{id:string;name:string}[];
  listFiles:DirectoryPage;readFile:FileTextResult; revealFile:void;
  resolveFile:string;undoPreview:{files:string[];token?:string;message:string};undoConfirm:string;questionAnswers:string[];resume:string;compact:{changed:boolean;message:string};cliReport:string;turnDiff:WorkDiffFile[]; deleteChat:boolean; rename:void; effort:WorkEffort; setPermission:WorkEffort; setEffort:WorkEffort; setModel:WorkEffort;
  jobOutput:import("@autopilot-agent/core").JobReadView["output"] & {status: string}; threadStatus:{id:string;title:string;status:string;messages:{id:string;content:string;status:string;mode:string}[]}[]; openLink:void; skills:{qualifiedName:string; displayName:string; description:string}[]; jobs:{jobId:string;status:string;canStop:boolean;startedAt?:number;finishedAt?:number}[]; inputs:{fileMentions?:WorkFileMention[];filePrompt?:boolean;editable?:boolean;sourceThread?:string;inputId:string;content:string;delivery:string;status:string;attachments:{id:string;name:string}[];skills:string[];skillMentions?:WorkSkillMention[]}[]; resendInput:void; stopJob:void; image:string; deliver:void|string[]; cancelInput:void; enableThreads:void; preview:void; branch:BranchDiff; cancelBranch:void;
  leaveBrowser:void;selectBrowser:void;folders: WorkFolder[]; pick: WorkFolder | null; chats: WorkChat[]; create: WorkChat; open: WorkView;
  remove: boolean; retry: void; send: void|string[]; stop: boolean; approve: void; answer: void;
}
export interface WorkSessionBridge {
  request<C extends WorkCommand>(command: C): Promise<WorkResults[C["op"]]>;
  observeFolders?(changed:()=>void):()=>void;
  observe(workspaceId: string, sessionId: string, changed: () => void): () => void;
}
declare global { interface Window { autopilotWork: WorkSessionBridge } }

