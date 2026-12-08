// 普通 Work 的 Electron 边界：原生目录/确认框、受信工作区注册、每目录独立 Worker 与受限观察。
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import type { BrowserHost } from "../browser/browser-host";
import { BrowserAccess, readBrowserAuthorization } from "../browser/browser-access";
import { parseBrowserOperation, type BrowserBinding } from "@autopilot-agent/core";
import { fork } from "node:child_process";
import { resolveCliRuntime } from "../terminal/terminal-host";
import { statSync,existsSync,mkdirSync,writeFileSync,rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID,createHash } from "node:crypto";
import { canonicalizeNodePath, createNodeTrustPolicy, createNodeWorkspaceId, createNodeWorkspaceRegistry, resolveNodeStateRoot } from "@autopilot-agent/adapters";
import { validWorkPath } from "../../shared/work/work-file-path";
import { sessionPluginVersion, hasWorkFork, hasWorkFiles, hasWorkFileCommands, hasOrderedInputs, hasAnswerDetails, hasWorkPermission, validComparison, workPanelKey,hasWorkModel, hasWorkSessionPanels, WORK_FOLDERS_CHANGED, WORK_DIRECTORY_DISPLAY, WORK_CHANNEL, WORK_OBSERVE, WORK_CHANGED, hasWorkLayout, hasWorkTools, type WorkCommand, type WorkEffort, type WorkResults, type WorkFolder, type WorkTurnIndicator } from "../../shared/work/work-session-contract";
import { apPermissionNames, isApPermissionMode } from "../../shared/workspace";
import { isBootstrapRequestAllowed } from "../ipc-policy";
import { attachWorkProviderTransport } from "./work-provider-host";

const registry = createNodeWorkspaceRegistry();
const workers = new Map<string, ReturnType<typeof startWorker>>();
let visibleChat: {workspaceId:string;sessionId:string}|undefined;
let workBrowserHost:BrowserHost;
let workAccess:BrowserAccess;
let workBrowserId:string|null=null;
let sessionPanels=false;
let orderedInputs=false;
let selectionEpoch=0;
const workSessionScopes=new Map<string,string>();
const retiredSessions=new Set<string>();
/** Worker 的真实 sessionId 与 UI 的选择共用范围键，登记后台页不切前台。 */
function browserScope(folder:string,session?:string){
  const scope="work:"+workPanelKey(folder,sessionPanels?session:undefined);
  if(retiredSessions.has(scope))throw new Error("WORK_BROWSER_SESSION_CLOSED");
  if(sessionPanels && session && !workSessionScopes.has(scope)){
    workSessionScopes.set(scope,folder);
    void syncWorkBrowsers(workBrowserHost,shellActive,shellScopes).catch(function disconnected(){});
  }
  return scope;
}
let shellActive:string|null=null;
let shellScopes:{id:string;name:string}[]=[];
/** 共享 Registry 可能被其他宿主重新登记；仅本 Desktop 的显式添加恢复入口。 */
function removalMarker(id:string){return join(app.getPath("userData"),"work-navigation",createHash("sha256").update(id).digest("hex"));}
/** 导航和浏览器使用同一份可见目录集合。 */
function visibleFolders(){return registry.list().filter(function visible(f){return !existsSync(removalMarker(f.workspaceId));});}
/** 一次合并三种模式的工作区，防止切换模式回收后台标签。 */
export function syncWorkBrowsers(browser:BrowserHost,active:string|null,scopes:{id:string;name:string}[]){
  shellActive=active;shellScopes=scopes;
  const folders=new Map((workBrowserHost?visibleFolders():[]).map(function entry(f){return [f.workspaceId,f.displayName];}));
  const work=[...folders].map(function entry([id,name]){return {id:"work:"+id,name};});
  for(const [id,folder] of workSessionScopes){const name=folders.get(folder);if(name)work.push({id,name});}
  return browser.setWorkspaces(workBrowserId ?? active,[...scopes,...work]);
}
/** Browser IPC 只接受当前可见工作区。 */
export function currentBrowserWorkspace(fallback:string|null){return workBrowserId ?? fallback;}
const removing = new Set<string>();
const lost = new Set<string>();
let notifyFolders:(()=>void)|undefined;
let notify: ((workspaceId: string, sessionId: string) => void) | undefined;
let closing = false;
let nodeRuntime: ReturnType<typeof resolveCliRuntime> | undefined;

/** Worker 只接收主进程查得的规范目录，按 RPC 标识配对结果；退出使所有在途请求明确失败。 */
function startWorker(id: string, root: string, node: string) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("AUTOPILOT_BROWSER_")) delete env[key];
  const child = fork(join(__dirname, "work-session-worker.cjs"), [root,...(orderedInputs?["ordered-inputs"]:[])], { execPath: node, execArgv: [], env, windowsHide: true, stdio: ["ignore","ignore","ignore","ipc"] });
  attachWorkProviderTransport(child, function canOpen() { return !closing && workers.get(id)?.child === child; });
  const pending = new Map<string, { resolve(value: unknown): void; reject(e: Error): void }>();
  let intentional = false;
  /** 私有管道仅发送经过白名单校验的命令。 */
  function call(command: WorkCommand | { op: "activity" | "ownedActivity" | "pause" | "shutdown" },panelLifetime=false) {
    return new Promise<unknown>(function request(resolve, reject) {
      const key = randomUUID();
      // 手动压缩等待采样器返回或 Worker 退出，避免长请求仍在执行时提前解锁。
      const timer = command.op==="compact" || panelLifetime?undefined:setTimeout(function expired() { pending.delete(key); if(command.op==="branch" && child.connected)child.send({id:randomUUID(),command:{op:"cancelBranch",workspaceId:id,requestId:command.requestId??key}},function ignored(){}); reject(new Error(command.op==="resume" || command.op==="retry"?"WORK_RESULT_UNCONFIRMED":"WORK_REQUEST_TIMEOUT")); }, 30000);
      pending.set(key, {
        resolve: function done(value) { clearTimeout(timer); resolve(value); },
        reject: function failed(error) { clearTimeout(timer); reject(error); },
      });
      try { child.send({ id: key, command:command.op==="branch"?{...command,requestId:command.requestId??key}:command }, function sent(error) { if (error) { pending.delete(key); clearTimeout(timer); reject(new Error("WORK_WORKER_LOST")); } }); } catch { pending.delete(key); clearTimeout(timer); reject(new Error("WORK_WORKER_LOST")); }
    });
  }
  const runningSessions=new Set<string>();
  const awaitingApproval=new Set<string>();
  const awaitingAnswer=new Set<string>();
  const turnIndicators=new Map<string,WorkTurnIndicator>();
  const calls=new Map<string,AbortController>();
  const turns=new Map<string,Set<string>>();
  const principalId=randomUUID();
  function caller(session:string){return sessionPanels?JSON.stringify([principalId,session]):principalId;}
  /** 每次调用由本目录独立 Worker 提交，回执与权限按真实 Session/Turn 回收。 */
  async function browserCall(m:{browserRequest:string;binding:BrowserBinding;callId:string;operation:unknown;authorization?:unknown}){
    const key=JSON.stringify([m.binding.sessionId,m.binding.turnId]);
    const controller=new AbortController();calls.set(m.browserRequest,controller);
    try{
      if(!registry.get(id)||removing.has(id)||closing || workers.get(id)?.child!==child)throw new Error("BROWSER_TURN_UNAVAILABLE");
      const seen=turns.get(key)??new Set();if(seen.has(m.callId))throw new Error("BROWSER_CALL_REPLAY");seen.add(m.callId);turns.set(key,seen);
      workAccess.begin({id:caller(m.binding.sessionId),kind:"ap",label:"Work AP",workspace:registry.get(id)!.displayName,workspaceRoot:root,desktopWorkspaceId:browserScope(id,m.binding.sessionId)},key);
      const value=await workAccess.request(caller(m.binding.sessionId),key,parseBrowserOperation(m.operation),controller.signal,readBrowserAuthorization(m.authorization));
      if(child.connected)child.send({browserResult:m.browserRequest,value});
    }catch(e){if(child.connected)child.send({browserResult:m.browserRequest,error:e instanceof Error && /^BROWSER_[A-Z_]+$/.test(e.message)?e.message:"BROWSER_REQUEST_FAILED"});}
    finally{calls.delete(m.browserRequest);}
  }
  child.on("message",function browser(m:{previewUrl?:string;previewRequest?:string;previewSession?:string;browserEnd?:BrowserBinding;browserCancel?:string;browserRequest?:string;binding:BrowserBinding;operation:unknown;callId:string}){
    if(m.previewUrl && m.previewRequest){
      const entry=registry.get(id);
      const opening=entry && (!sessionPanels || !!m.previewSession && !retiredSessions.has("work:"+workPanelKey(id,m.previewSession))) && !removing.has(id) && !closing && workers.get(id)?.child===child ? workBrowserHost.open(m.previewUrl,"manual",entry.displayName,undefined,browserScope(id,m.previewSession)) : Promise.reject();
      void opening.then(function opened(){if(child.connected)child.send({browserResult:m.previewRequest,value:true});},function failed(){if(child.connected)child.send({browserResult:m.previewRequest,error:"WORK_PREVIEW_UNAVAILABLE"});});
    }
    if(m.browserRequest)void browserCall({...m,browserRequest:m.browserRequest});
    if(m.browserCancel)calls.get(m.browserCancel)?.abort();
    if(m.browserEnd){const key=JSON.stringify([m.browserEnd.sessionId,m.browserEnd.turnId]);turns.delete(key);void workAccess.end(caller(m.browserEnd.sessionId),key);}
  });
  child.on("message", function receive(m: { id: string; changed?: string; running?:boolean; activeTurnId?:string; terminal?:Pick<WorkTurnIndicator,"turnId"|"phase">; awaitingApproval?:boolean; awaitingAnswer?:boolean; error?: string; value?: unknown }) {
    if (typeof m.changed === "string") {
      if(workers.get(id)?.child!==child)return;
      let different=runningSessions.has(m.changed)!==!!m.running || awaitingApproval.has(m.changed)!==!!m.awaitingApproval || awaitingAnswer.has(m.changed)!==!!m.awaitingAnswer;
      const prior=turnIndicators.get(m.changed);
      if(m.terminal && (prior?.turnId!==m.terminal.turnId || prior.phase!==m.terminal.phase)){
        const foreground=visibleChat?.workspaceId===id && visibleChat.sessionId===m.changed;
        turnIndicators.set(m.changed,{sessionId:m.changed,...m.terminal,unread:!foreground && (m.terminal.phase==="success" || m.terminal.phase==="failure")});
        different=true;
      }else if(!m.terminal && m.activeTurnId && prior && (!prior.unread && prior.turnId!==m.activeTurnId)){
        turnIndicators.delete(m.changed);
        different=true;
      }
      if(m.running)runningSessions.add(m.changed);else runningSessions.delete(m.changed);
      if(m.awaitingApproval)awaitingApproval.add(m.changed);else awaitingApproval.delete(m.changed);
      if(m.awaitingAnswer)awaitingAnswer.add(m.changed);else awaitingAnswer.delete(m.changed);
      if(different)notifyFolders?.();
      notify?.(id,m.changed);return;
    }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error)); else p.resolve(m.value);
  });
  /** 无法启动和异常退出均撤销在途操作。 */
  function failed() {
    for(const controller of calls.values()) controller.abort();
    for(const key of turns.keys())void workAccess.end(caller(JSON.parse(key)[0]),key);turns.clear();
    if(workers.get(id)?.child===child){workers.delete(id);if(!intentional){lost.add(id);notify?.(id,"");}notifyFolders?.();}
    for (const p of pending.values()) p.reject(new Error("WORK_WORKER_LOST"));
    pending.clear();
  }
  child.once("error", failed); child.once("exit", failed);
  return { call, child, runningSessions, awaitingApproval, awaitingAnswer, turnIndicators, close: function close() { intentional = true; child.kill(); } };
}

/** 只接受具名字段、有限文本和结构化答案；调用方不能传路径、配置或执行载荷。 */
function valid(value: unknown): value is WorkCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  const keys: Record<string,string[]> = { forkSession:["workspaceId","sessionId","turnId","requestId"],listAttachments:["workspaceId","sessionId"],undoPreview:["workspaceId","sessionId","turnId"],undoConfirm:["workspaceId","sessionId","turnId","token"],resolveFile:["workspaceId","sessionId","path"],revealFile:["workspaceId","sessionId","path"], listFiles:["workspaceId","sessionId","path","offset"],readFile:["workspaceId","sessionId","path"],questionAnswers:["workspaceId","sessionId","turnId","requestId"],resume:["workspaceId","sessionId","turnId"],compact:["workspaceId","sessionId","turnId"],cliReport:["workspaceId","sessionId","content"],resendInput:["workspaceId","sessionId","id","content"],setPermission:["workspaceId","sessionId","mode"], turnDiff:["workspaceId","sessionId","turnId"],deleteChat:["workspaceId","sessionId"],setModel:["workspaceId","sessionId","provider","modelId"],rename:["workspaceId","sessionId","title"], effort:["workspaceId","sessionId"], setEffort:["workspaceId","sessionId","effort"], folders: [], pick: [], leaveBrowser:[],selectBrowser:["workspaceId"],branch:["workspaceId"],cancelBranch:["workspaceId","requestId"], ...Object.fromEntries(["threadStatus","skills","jobs","inputs","enableThreads"].map(function scoped(op){return [op,["workspaceId","sessionId"]];})), ...Object.fromEntries(["jobOutput","image","stopJob","cancelInput","preview"].map(function scoped(op){return [op,["workspaceId","sessionId","id"]];})), openLink:["workspaceId","sessionId","url"], deliver:["workspaceId","sessionId","turnId","requestId","content","delivery","skills","images"], chats: ["workspaceId"], create: ["workspaceId"], remove: ["workspaceId"], open: ["workspaceId","sessionId"], send: ["workspaceId","sessionId","content","requestId"], stop: ["workspaceId","sessionId","turnId"], retry: ["workspaceId","sessionId","turnId","interactionId"], answer: ["workspaceId","sessionId","turnId","interactionId","answers"], approve: ["workspaceId","sessionId","turnId","interactionId","decision"] };
  if (typeof c.op !== "string" || !Object.hasOwn(keys,c.op)) return false;
  const fields = keys[c.op];
  if(c.op==="send" || c.op==="deliver") for(const key of ["pinned","skillMentions","fileMentions","attachmentIds"])if(Object.hasOwn(c,key))fields.push(key);
  if (c.op === "send") for (const key of ["skills","images"]) if (Object.hasOwn(c,key)) fields.push(key);
  if(c.op==="jobOutput")for(const k of ["stdoutCursor","stderrCursor"])if(Object.hasOwn(c,k))fields.push(k);
  if(c.op==="stop" && Object.hasOwn(c,"question"))fields.push("question");
  if(c.op==="selectBrowser" && Object.hasOwn(c,"sessionId"))fields.push("sessionId");
  if(c.op==="branch" && Object.hasOwn(c,"requestId"))fields.push("requestId");
  if(c.op==="branch" && Object.hasOwn(c,"comparison"))fields.push("comparison");
  if(c.op==="branch" && Object.hasOwn(c,"fileKey"))fields.push("fileKey");
  if (Object.keys(c).length !== fields.length + 1) return false;
  return fields.every(function field(k) {
    const v = c[k];
    if(k==="attachmentIds")return Array.isArray(v) && v.length<=10 && v.every(function asset(id){return typeof id==="string" && /^[a-f0-9-]{36}$/i.test(id);});
    if(k==="path")return validWorkPath(v) || c.op==="listFiles" && v==="";
    if(k==="stdoutCursor" || k==="stderrCursor")return typeof v==="string" && v.length>0 && v.length<=2048;
    if(k==="offset")return typeof v==="number" && Number.isSafeInteger(v) && v>=0;
    if(k==="question")return v===true;
    if(k==="comparison")return validComparison(v);
    if(k==="fileKey")return typeof v==="string" && /^[a-f0-9]{64}:[a-f0-9]{64}$/.test(v);
    if(k==="modelId" || k==="provider")return typeof v==="string" && v.length>0 && v.length<=256 && !/[\x00-\x1f]/.test(v);
    if(k==="mode")return isApPermissionMode(v);
    if(k==="effort")return ["none","low","medium","high","xhigh","max"].includes(String(v)) && typeof v==="string";
    if(k==="title")return typeof v==="string" && !!v.trim() && v.trim().length<=200;
    if(k==="url") return typeof v==="string" && v.length<=8192;
    if (k === "delivery") return v === "steer" || v === "queue";
    if(k==="fileMentions")return Array.isArray(v) && v.length<=32 && v.every(function mention(m){return m && Object.keys(m).length===2 && validWorkPath(m.path) && Number.isSafeInteger(m.start) && m.start>=0 && typeof c.content==="string" && c.content.startsWith("@"+m.path,m.start);});
    if(k==="skillMentions")return Array.isArray(v) && v.length<=32 && v.every(function valid(m){return m && Object.keys(m).length===3 && typeof m.skillRef==="string" && m.skillRef.length<=256 && typeof m.label==="string" && m.label.length>0 && m.label.length<=256 && Number.isSafeInteger(m.start) && m.start>=0 && typeof c.content==="string" && c.content.startsWith("/"+m.label,m.start);});
    if (k === "skills" || k==="pinned") return Array.isArray(v) && v.length <= 32 && v.every(function skill(s){return typeof s === "string" && s.length <= 256;});
    if (k === "images") return Array.isArray(v) && v.length <= 10 && v.every(function image(i){return i && Object.keys(i).length === 3 && typeof i.name === "string" && i.name.length <= 256 && /^image\/(png|jpeg|gif|webp)$/.test(i.mimeType) && typeof i.data === "string";}) && v.reduce(function sum(n,i){return n+i.data.length;},0) <= 28_000_000;
    if (k === "content") return typeof v === "string" && (!!v.trim() || Array.isArray(c.images) && c.images.length > 0 || Array.isArray(c.attachmentIds) && c.attachmentIds.length>0) && v.length <= 100000;
    if (k === "decision") return ["allow_once","allow_session","allow_workspace","deny"].includes(String(v));
    if (k === "answers") return Array.isArray(v) && v.length > 0 && v.length <= 32 && v.every(function answer(a) {
      return a && typeof a === "object" && Object.keys(a).every(function allowed(key) { return ["id","selected","custom"].includes(key); }) && typeof a.id === "string" && a.id.length <= 256 && Array.isArray(a.selected) && a.selected.length <= 16 && a.selected.every(function option(s: unknown) { return typeof s === "string" && s.length <= 2048; }) && (a.custom === undefined || typeof a.custom === "string" && a.custom.length <= 8000);
    });
    return typeof v === "string" && /^[\w.:-]{1,160}$/.test(v);
  });
}

/** 每次按 registry 复验真实目录和 Trust，拒绝路径替换或跨目录使用 Session。 */
async function workerFor(id: string) {
  if(removing.has(id))throw new Error("WORK_REMOVE_PENDING");
  if(existsSync(removalMarker(id)))throw new Error("WORK_DIRECTORY_UNAVAILABLE");
  if (lost.has(id)) throw new Error("WORK_WORKER_LOST");
  const entry = registry.get(id);
  if (!entry || createNodeWorkspaceId(entry.workspaceRoot) !== id || !statSync(entry.workspaceRoot, { throwIfNoEntry: false })?.isDirectory()) throw new Error("WORK_DIRECTORY_UNAVAILABLE");
  if ((await createNodeTrustPolicy({ stateRoot: resolveNodeStateRoot({ workspaceRoot: entry.workspaceRoot }) }).getTrustStatus(entry.workspaceRoot)).status !== "trusted") throw new Error("WORK_TRUST_REQUIRED");
  nodeRuntime ??= resolveCliRuntime(app.getAppPath(), process.resourcesPath, app.isPackaged).catch(function retry(error) { nodeRuntime = undefined; throw error; });
  const { node } = await nodeRuntime;
  if(removing.has(id))throw new Error("WORK_REMOVE_PENDING");
  if (registry.get(id)?.workspaceRoot !== entry.workspaceRoot || lost.has(id)) throw new Error("WORK_DIRECTORY_UNAVAILABLE");
  let worker = workers.get(id);
  if (!worker) { worker = startWorker(id, entry.workspaceRoot, node); workers.set(id, worker); }
  return worker;
}

/** 目录只来自原生选择；信任按共享状态根保存，重复选择使用 Registry 的稳定 ID。 */
async function pick(window: BrowserWindow, confirmTrust:(root:string)=>Promise<boolean>): Promise<WorkFolder | null> {
  const result = await dialog.showOpenDialog(window, { title: "选择 Work 工作区", properties: ["openDirectory"] });
  if (result.canceled || !result.filePaths[0]) return null;
  const root = canonicalizeNodePath(result.filePaths[0]);
  const policy = createNodeTrustPolicy({ stateRoot: resolveNodeStateRoot({ workspaceRoot: root }) });
  if ((await policy.getTrustStatus(root)).status !== "trusted") {
    if (!await confirmTrust(root) || window.isDestroyed()) return null;
    if (canonicalizeNodePath(result.filePaths[0]) !== root) throw new Error("WORK_DIRECTORY_UNAVAILABLE");
    await policy.grantTrust(root);
  }
  const { workspaceId, displayName } = registry.register(root);
  rmSync(removalMarker(workspaceId),{force:true});
  return { workspaceId, displayName };
}

/** 删除先确认，确认后重新读活动并封锁新提交，只有精确暂停核对成功才移除索引。 */
async function remove(id:string,confirm:(name:string)=>Promise<boolean>) {
  if(removing.has(id))throw new Error("WORK_REMOVE_PENDING");
  const entry=registry.get(id);
  if(!entry)throw new Error("WORK_DIRECTORY_UNAVAILABLE");
  removing.add(id);
  try{
    if(!await confirm(entry.displayName))return false;
    if(registry.get(id)?.workspaceRoot!==entry.workspaceRoot || closing)throw new Error("WORK_DIRECTORY_UNAVAILABLE");
    const worker=workers.get(id);
    if(worker){
      await worker.call({op:"pause"});
      if(workers.get(id)!==worker)throw new Error("WORK_STOP_PENDING");
      worker.close();workers.delete(id);
    }
    if(registry.get(id)?.workspaceRoot!==entry.workspaceRoot)throw new Error("WORK_DIRECTORY_UNAVAILABLE");
    mkdirSync(join(app.getPath("userData"),"work-navigation"),{recursive:true});
    writeFileSync(removalMarker(id),"");
    try{registry.remove(id);}catch(e){rmSync(removalMarker(id),{force:true});throw e;}
    lost.delete(id);
    if(workBrowserId==="work:"+id || workBrowserId && workSessionScopes.get(workBrowserId)===id){workBrowserId=null;selectionEpoch++;}
    for(const [scope,folder] of workSessionScopes)if(folder===id)workSessionScopes.delete(scope);
    if(workBrowserHost)void syncWorkBrowsers(workBrowserHost,shellActive,shellScopes).catch(function disconnected(){});
    return true;
  } finally {removing.delete(id);}
}

/** 新窗口只替换 IPC/观察绑定，macOS 关窗继续保留执行 Worker。 */
export function attachWorkSessions(window: BrowserWindow, url: string, browser:BrowserHost, access:BrowserAccess, version:string|undefined, confirmTrust:(root:string)=>Promise<boolean>, confirmRemove:(name:string,chat?:boolean)=>Promise<boolean>, confirmPermission:(name:string)=>Promise<boolean>) {
  workBrowserHost=browser;workAccess=access;workBrowserId=null;sessionPanels=hasWorkSessionPanels(version);orderedInputs=hasOrderedInputs(version);selectionEpoch++;
  ipcMain.removeHandler(WORK_CHANNEL);
  type Observation={key:string;folder:string;chat:string;ready:boolean;failed?:boolean;opening:Promise<unknown>};
  let observed:Observation|undefined;
  /** 文件授权与首次展示共享真正的 open；读取失败后允许原目标再次核验。 */
  function openObserved(target:Observation){
    target.ready=false;target.failed=false;
    target.opening=(async function open(){
      const worker=await workerFor(target.folder);
      const view=await worker.call({op:"open",workspaceId:target.folder,sessionId:target.chat});
      if(observed===target){
        target.ready=true;
        visibleChat={workspaceId:target.folder,sessionId:target.chat};
        const indicator=worker.turnIndicators.get(target.chat);
        if(indicator?.unread){worker.turnIndicators.set(target.chat,{...indicator,unread:false});notifyFolders?.();}
      }
      return view;
    })().catch(function failed(error){target.failed=true;throw error;});
    return target.opening;
  }
  // 在首次 await 前登记，快速切换也能取消仍在等待 Worker 启动的请求。
  const branchCalls=new Map<string,()=>void>();
  function cancelWindowScans(){for(const cancel of branchCalls.values())cancel();}
  window.once("closed",cancelWindowScans);
  window.webContents.on("render-process-gone",cancelWindowScans);
  visibleChat=undefined;
  notifyFolders=function invalidate(){if(!window.isDestroyed() && window.webContents.getURL()===url)window.webContents.send(WORK_FOLDERS_CHANGED);};
  notify = function publish(workspaceId, sessionId) {
    if (!observed?.ready || workspaceId !== observed.folder || (sessionId && sessionId !== observed.chat)) return;
    if (!window.isDestroyed() && window.webContents.getURL() === url) window.webContents.send(WORK_CHANGED, observed.key);
  };
  ipcMain.removeHandler(WORK_OBSERVE);
  ipcMain.handle(WORK_OBSERVE, async function observe(event, key: unknown, ...ids: unknown[]) {
    if (!isBootstrapRequestAllowed(event.sender.id, window.webContents.id, event.senderFrame === window.webContents.mainFrame, event.senderFrame?.url ?? "", url, 0) || typeof key !== "string" || !/^[a-f0-9-]{36}$/.test(key)) throw new Error("WORK_REQUEST_INVALID");
    if (!ids.length) { if (observed?.key === key){observed=undefined;visibleChat=undefined;} return; }
    const command = { op: "open", workspaceId: ids[0], sessionId: ids[1] };
    if (ids.length !== 2 || !valid(command)) throw new Error("WORK_REQUEST_INVALID");
    const target = { key, folder: command.workspaceId as string, chat: command.sessionId as string, ready: false, opening:Promise.resolve() };
    observed = target;
    visibleChat=undefined;
    await openObserved(target);
  });
  ipcMain.handle(WORK_CHANNEL, async function handle(event, c: unknown, ...extra: unknown[]) {
    try {
      if (!isBootstrapRequestAllowed(event.sender.id, window.webContents.id, event.senderFrame === window.webContents.mainFrame, event.senderFrame?.url ?? "", url, 0) || extra.length || !valid(c) || closing) throw new Error("WORK_REQUEST_INVALID");
      if((c.op==="undoPreview" || c.op==="undoConfirm" || c.op==="resolveFile") && !hasWorkFileCommands(version) || c.op==="revealFile" && !hasWorkFork(version) && version!=="0.3.0-s7.23")throw new Error("WORK_REQUEST_INVALID");
      if(c.op==="open" && observed?.folder===c.workspaceId && observed.chat===c.sessionId && !observed.ready){
        const target=observed;
        return await (target.failed?openObserved(target):target.opening);
      }
      const fileRequest=c.op==="resolveFile" || c.op==="listFiles" || c.op==="readFile" || c.op==="revealFile" || ((c.op==="send" || c.op==="deliver") && !!c.fileMentions);
      const fileScope=fileRequest?observed:undefined;
      if(fileRequest){
        if(!hasWorkFiles(version) || !fileScope || fileScope.folder!==c.workspaceId || fileScope.chat!==c.sessionId)throw new Error("WORK_FILE_SCOPE");
        await fileScope.opening;
        if(observed!==fileScope || !fileScope.ready)throw new Error("WORK_FILE_SCOPE");
      }
      if(c.op==="questionAnswers" && !hasAnswerDetails(version))throw new Error("WORK_REQUEST_INVALID");
      const forkCommand=c.op==="forkSession" || c.op==="listAttachments" || ((c.op==="send" || c.op==="deliver") && !!c.attachmentIds?.length);
      if(forkCommand && (!hasWorkFork(version) || !observed?.ready || observed.folder!==c.workspaceId || observed.chat!==c.sessionId))throw new Error("WORK_REQUEST_INVALID");
      const scopedCommand=c.op==="undoPreview" || c.op==="undoConfirm" || c.op==="questionAnswers" || c.op==="resume" || c.op==="compact" || c.op==="cliReport";
      const permissionTarget=c.op==="setPermission" || scopedCommand || forkCommand?observed:undefined;
      if(scopedCommand && ((!hasAnswerDetails(version) && version!=="0.3.0-s7.14" && version!=="0.3.0-s7.13") || !permissionTarget?.ready || permissionTarget.folder!==c.workspaceId || permissionTarget.chat!==c.sessionId))throw new Error("WORK_REQUEST_INVALID");
      if(c.op==="resendInput" && (!hasOrderedInputs(version) || observed?.folder!==c.workspaceId || observed.chat!==c.sessionId))throw new Error("WORK_REQUEST_INVALID");
      if(c.op==="setPermission"){
        const target=permissionTarget;
        if(!hasWorkPermission(version) || !target?.ready || target.chat!==c.sessionId || target.folder!==c.workspaceId)throw new Error("WORK_REQUEST_INVALID");
        if(c.mode==="full_access"){
          const worker=await workerFor(c.workspaceId);
          const current=await worker.call({op:"effort",workspaceId:c.workspaceId,sessionId:c.sessionId}) as WorkEffort;
          if(observed!==target || closing || window.isDestroyed())throw new Error("WORK_PERMISSION_CANCELLED");
          if(current.permissionMode==="full_access")return current;
        }
        const approved=c.mode!=="full_access" || await confirmPermission(apPermissionNames[c.mode]);
        if(!approved || observed!==target || window.isDestroyed() || closing)throw new Error("WORK_PERMISSION_CANCELLED");
      }
      if(c.op==="turnDiff" && !hasWorkSessionPanels(version) && version!=="0.3.0-s7.8")throw new Error("WORK_REQUEST_INVALID");
      if((c.op==="send" || c.op==="deliver") && c.skillMentions && !hasWorkSessionPanels(version) && version!=="0.3.0-s7.8" && version!=="0.3.0-s7.7")throw new Error("WORK_REQUEST_INVALID");
      if(c.op==="deleteChat" && !hasWorkSessionPanels(version) && version!=="0.3.0-s7.8" && version!=="0.3.0-s7.5" && version!=="0.3.0-s7.6" && version!=="0.3.0-s7.7" || c.op==="setModel" && !hasWorkModel(version))throw new Error("WORK_REQUEST_INVALID");
      if(["rename","effort","setEffort","setPermission"].includes(c.op) && !hasWorkLayout(version))throw new Error("WORK_REQUEST_INVALID");
      if(!hasWorkTools(version) && (!["folders","pick","chats","create","remove","open","send","stop","retry","approve","answer"].includes(c.op) || c.op==="send" && (c.images || c.skills || c.pinned)))throw new Error("WORK_REQUEST_INVALID");
      if(c.op==="leaveBrowser"){selectionEpoch++;window.webContents.send(WORK_DIRECTORY_DISPLAY,null);workBrowserId=null;return syncWorkBrowsers(browser,shellActive,shellScopes);}
      if(c.op==="selectBrowser"){const epoch=++selectionEpoch;const entry=registry.get(c.workspaceId);if(!entry || existsSync(removalMarker(c.workspaceId)))throw new Error("WORK_DIRECTORY_UNAVAILABLE");if(c.sessionId){
        if(!sessionPanels)throw new Error("WORK_REQUEST_INVALID");
        const worker=await workerFor(c.workspaceId);await worker.call(c);
        if(epoch!==selectionEpoch || workers.get(c.workspaceId)!==worker || removing.has(c.workspaceId))return;
      }
      window.webContents.send(WORK_DIRECTORY_DISPLAY,{id:c.workspaceId,path:entry.workspaceRoot});workBrowserId=browserScope(c.workspaceId,c.sessionId);return syncWorkBrowsers(browser,shellActive,shellScopes);}
      if (c.op === "folders") return visibleFolders().map(function folder({workspaceId,displayName}) {
        const worker=workers.get(workspaceId);
        return {workspaceId,displayName,runningSessions:[...(worker?.runningSessions??[])],awaitingApproval:[...(worker?.awaitingApproval??[])],awaitingAnswer:[...(worker?.awaitingAnswer??[])],turnIndicators:[...(worker?.turnIndicators.values()??[])]};
      });
      if (c.op === "pick") return await pick(window,confirmTrust);
      if (!("workspaceId" in c) || removing.has(c.workspaceId)) throw new Error("WORK_REMOVE_PENDING");
      if (c.op === "remove") return await remove(c.workspaceId,confirmRemove);
      if(c.op==="cancelBranch"){branchCalls.get(JSON.stringify([c.workspaceId,c.requestId]))?.();return;}
      if(c.op==="branch"){
        const requestId=c.requestId??randomUUID(),key=JSON.stringify([c.workspaceId,requestId]);
        if(branchCalls.has(key))throw new Error("WORK_REQUEST_INVALID");
        let worker:Awaited<ReturnType<typeof workerFor>>|undefined,cancelled=false;
        function cancel(){
          if(cancelled)return;
          cancelled=true;
          if(worker)void worker.call({op:"cancelBranch",workspaceId:folder,requestId}).catch(function closed(){});
        }
        const folder=c.workspaceId;
        branchCalls.set(key,cancel);
        try{
          worker=await workerFor(folder);
          if(cancelled || closing || removing.has(folder) || workers.get(folder)!==worker)throw new Error("WORK_BRANCH_CANCELLED");
          const result=await worker.call({...c,requestId},!!c.requestId);
          if(cancelled)throw new Error("WORK_BRANCH_CANCELLED");
          return result;
        }finally{branchCalls.delete(key);}
      }
      const worker = await workerFor(c.workspaceId);
      if (removing.has(c.workspaceId) || closing || workers.get(c.workspaceId) !== worker) throw new Error("WORK_REMOVE_PENDING");
      if(c.op==="deleteChat"){
        const rows=await worker.call({op:"chats",workspaceId:c.workspaceId}) as {id:string;title:string}[];
        const chat=rows.find(function match(row){return row.id===c.sessionId;});
        if(!chat)throw new Error("WORK_OWNERSHIP_DENIED");
        if(!await confirmRemove(chat.title,true))return false;
        if(await workerFor(c.workspaceId)!==worker || removing.has(c.workspaceId))throw new Error("WORK_REMOVE_PENDING");
      }
      if(fileScope && observed!==fileScope)throw new Error("WORK_FILE_SCOPE");
      if(permissionTarget && (observed!==permissionTarget || window.isDestroyed() || window.webContents.getURL()!==url))throw new Error("WORK_PERMISSION_CANCELLED");
      const result=await worker.call(c);
      if(fileScope && observed!==fileScope)throw new Error("WORK_FILE_SCOPE");
      if(c.op==="revealFile"){
        if(window.isDestroyed() || window.webContents.getURL()!==url || typeof result!=="string")throw new Error("WORK_FILE_SCOPE");
        const label=process.platform==="darwin"?"在 Finder 中显示":"在文件资源管理器中显示";
        let selected=false;
        await new Promise<void>(function show(resolve){
          Menu.buildFromTemplate([{label,click:function choose(){selected=true;}}]).popup({window,callback:resolve});
        });
        if(!selected)return;
        if(window.isDestroyed() || observed!==fileScope || await workerFor(c.workspaceId)!==worker)throw new Error("WORK_FILE_SCOPE");
        const path=await worker.call(c);
        if(window.isDestroyed() || window.webContents.getURL()!==url || observed!==fileScope || removing.has(c.workspaceId) || closing)throw new Error("WORK_FILE_SCOPE");
        if(typeof path!=="string" || path!==result)throw new Error("WORK_FILE_CHANGED");
        shell.showItemInFolder(path);
        return;
      }
      if(c.op==="open" && version!==sessionPluginVersion && version!=="0.3.0-s7.32"){
        const view=result as WorkResults["open"];
        if(view.turn?.interaction?.kind==="expired")return {...view,turn:{...view.turn,interaction:undefined,feedback:"工具审批已过期"}};
      }
      if(c.op==="questionAnswers" && observed!==permissionTarget)throw new Error("WORK_REQUEST_INVALID");
      if(c.op==="compact" && !hasAnswerDetails(version))return (result as WorkResults["compact"]).message;
      if(result===true && c.op==="deleteChat"){
        if(worker.turnIndicators.delete(c.sessionId))notifyFolders?.();
        const scope="work:"+workPanelKey(c.workspaceId,c.sessionId);
        retiredSessions.add(scope);workSessionScopes.delete(scope);if(workBrowserId===scope){workBrowserId=null;selectionEpoch++;}
        await syncWorkBrowsers(browser,shellActive,shellScopes);
      }
      return result;
    } catch (e) { throw new Error(e instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(e.message) ? e.message : "WORK_REQUEST_FAILED"); }
  });
}

/** 退出时仅清理本 Desktop 建立的 Worker；失败保留应用供复查。 */
export async function closeWorkSessions() {
  closing = true;
  try {
    for (const worker of workers.values()) await worker.call({ op: "shutdown" });
    for (const worker of workers.values()) worker.close();
    workers.clear();
  } finally { closing = false; }
}

/** 统一退出提醒包括本应用已挂接的普通 Work 宿主。 */
export async function hasWorkSessions() {
  for (const worker of workers.values()) {
    try { if (await worker.call({ op: "ownedActivity" })) return true; }
    catch { return true; }
  }
  return lost.size > 0;
}


