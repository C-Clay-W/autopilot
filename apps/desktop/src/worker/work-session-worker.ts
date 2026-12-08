// 普通 Work 执行宿主。每个进程只绑定一个规范目录，执行权只来自本进程启动的 Turn。
import { continuesWork } from "../shared/work/work-continuation";
import { parseSlashAction } from "../../../cli/src/slash";
import {line, timeline, locateInput, mentionsIn, projectToolEnvelope, type InputRow, type Message} from "./work-history-projection";
import {freezeWorkHistory, inheritedWorkLine, type WorkForkSnapshot} from "./work-fork-history";
import {resolveWorkFile,prepareWorkFiles,existingMarkdown,listWorkFiles,readWorkFile,revealWorkFile} from "./work-session-files";
import { mutationLabel,readTurnPatch } from "./work-turn-patch";
import { createBranchReader } from "./work-branch-diff";
import { createWorkPreviewService } from "./preview/work-preview-service";
import { extractWorkPreviewToolFacts } from "./preview/work-preview-facts";
import { workBrowser, navigatePreview } from "./work-browser-client";
import { workProviderFetch } from "./work-provider-fetch";
import { createNodeSessionImageStore, createNodeThreadRunner, createNodeWorkspaceId, createNodeStateRootId } from "@autopilot-agent/adapters";
import { readScopedForkSnapshot, createThreadDeliveryService, type ReasoningEffort, type SessionImageRef, type StartTurnInput } from "@autopilot-agent/core";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { basename } from "node:path";
import { createHash,randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createNodeUserSettingsService, createNodeSettingsLoader, createNodeTrustPolicy, resolveNodeStateRoot } from "@autopilot-agent/adapters";
import { capturePresentationInputPosition, redactPresentationText, createPresentationState, reducePresentationInput, selectToolCalls, type AgentPresentationState, type ToolCallItem } from "@autopilot-agent/presentation";
import { sanitizeEventForExternal, type AgentEvent, type AgentEventEnvelope, type AgentRuntime, type RuntimePorts, type Session } from "@autopilot-agent/core";
import type { WorkResults, WorkCommand, WorkSkillMention, WorkLine, WorkView, Interaction, WorkTurnIndicator } from "../shared/work/work-session-contract";

type Live = NonNullable<WorkView["turn"]> & { presentation: AgentPresentationState; controller: AbortController; child?:boolean; resumedChild?:boolean; stopping?:boolean; finishStop?:boolean; anchors?:Map<string,number>; pauseAfterRecord?:{requestId:string;content:string;consumed?:boolean;written?:boolean}; settled?: Promise<void>; saved: boolean; pins?:NonNullable<Session["presentation"]>["pinnedSkills"]; prompt?: Message; message: Message; continuation?: Parameters<AgentRuntime["turns"]["continue"]>[0] };
/** 私有 Node 子进程管道，不接受来自页面或网络的连接。 */
function reply(message: object) { if (process.connected) process.send?.(message); }
// 同一会话保留最近一次未确认请求的摘录；已投递的输入由 durable inbox 去重。
const preparedFiles=new Map<string,{id:string;value:Awaited<ReturnType<typeof prepareWorkFiles>>}>();
const workspaceRoot = process.argv[2];
const stateRoot = resolveNodeStateRoot({ workspaceRoot });
const trustPolicy = createNodeTrustPolicy({ stateRoot });
let configuredModels:readonly string[]=[];
const undoPreviews=new Map<string,{turnId:string;revision:string;token:string}>();
const reports = new Map<string, import("@autopilot-agent/cli/dist/controller.js").CliController>();
let forkCandidates:{key:string;ids:Set<string>}|undefined;
let desiredFork:{sessionId:string;key:string}|undefined;
let queryingFork=false;
/** 可选资格最多一个查询在途，只追赶最新目标；结果只通知其所属会话。 */
function scheduleForkPoints(sessionId:string,key:string){
  if(desiredFork?.key===key)return;
  desiredFork={sessionId,key};
  if(queryingFork)return;
  queryingFork=true;
  void (async function refresh(){
    try{
      while(desiredFork && forkCandidates?.key!==desiredFork.key){
        const target:{sessionId:string;key:string}=desiredFork,ids=new Set<string>();
        let cursor:number|undefined;
        try{
          do{
            const page=await runtime.sessions.listForkPoints({sessionId:target.sessionId,cursor,limit:100});
            for(const point of page.items)ids.add(point.turnId);
            cursor=page.nextCursor;
          }while(cursor!==undefined && desiredFork===target);
        }catch{ids.clear();}
        if(desiredFork===target){forkCandidates={key:target.key,ids};if(ids.size)changed(target.sessionId);}
      }
    }finally{queryingFork=false;}
  })();
}
const owned = new Map<string, Live>();
let runtime: AgentRuntime;
let runtimePorts: RuntimePorts;
let projectId: string | undefined;
let runner: ReturnType<typeof createNodeThreadRunner>;
const images = createNodeSessionImageStore(workspaceRoot);
/** 从同一会话的受管 Job 和持久工具结果恢复预览。 */
function jobsOf(sessionId:string) { return runtime.jobs.forSession({workspaceId:workspaceRoot, sessionId}); }
const previews = createWorkPreviewService({workspaceRoot, agentAuthorities:["localhost:3177","127.0.0.1:3177","[::1]:3177"], jobsOf, async factsOf(sessionId) { return extractWorkPreviewToolFacts(await runtimePorts.transcriptStore.getEvents(sessionId)); }});


/** 使用 CLI 与 Desktop 设置页共同的 Provider 装配，原生 ESM 在 Node 内解析。 */
async function initialize() {
  const localRequire = createRequire(__filename);
  const load = new Function("specifier", "return import(specifier)") as (url: string) => Promise<typeof import("@autopilot-agent/cli/dist/composition-root.js")>;
  const cli = await load(pathToFileURL(localRequire.resolve("@autopilot-agent/cli/dist/composition-root.js")).href);
  const loader=createNodeSettingsLoader();
  /** 和 Runtime 共享同一加载与热更新快照，仅保留可投影的候选身份。 */
  function rememberModels(snapshot:ReturnType<typeof loader.load>){
    configuredModels=snapshot.settings.modelCandidates.length ? snapshot.settings.modelCandidates : snapshot.settings.availableModels;
    return snapshot;
  }
  const root = cli.createCliCompositionRoot({ workspaceRoot, stateRoot, trustPolicy, enableUserQuestions: true,
    settingsLoader:{
      load:function load(path){return rememberModels(loader.load(path));},
      watch:function watch(path,update){return loader.watch(path,function reload(snapshot){update(rememberModels(snapshot));});},
    },
    workHost:{
      providerFetch: workProviderFetch,
      loadBrowser:function browser(){
        return {...workBrowser, async request(binding,callId,operation,signal,authorization){
          const live=owned.get(binding.sessionId);
          if(!live?.running || live.id!==binding.turnId || signal?.aborted || (await trustPolicy.getTrustStatus(workspaceRoot)).status!=="trusted")throw new Error("BROWSER_TURN_UNAVAILABLE");
          return workBrowser.request(binding,callId,operation,signal,authorization);
        }};
      },
      loadWorkPreview:function preview(){return previews;},
    },
    decoratePorts: function observe(ports) {
      runtimePorts = ports;
      const sink = ports.eventSink;
      const forks=ports.sessionForkStore;
      return { ...ports, sessionForkStore:forks && {...forks,async write(id:string,snapshot:WorkForkSnapshot,rows?:readonly Message[]){
        if(rows)await freezeDesktopHistory(snapshot,rows);
        await forks.write(id,snapshot);
      }}, eventSink: { async write(envelope) {
        await sink.write(envelope);
        if (envelope.event.type === "tool_result" && envelope.event.result.status === "success") {
          const detail = envelope.event.result.display?.detail;
          if (detail?.kind === "open_preview" && detail.autoOpen !== false) {
            if (detail.openWhen === "now") void openPreview(envelope.sessionId,detail.previewId).catch(function unavailable(){changed(envelope.sessionId);});
            else deferredPreviews.set(envelope.turnId,{sessionId:envelope.sessionId,id:detail.previewId});
          }
        }
        if (envelope.event.type === "turn_completed") {
          const target = deferredPreviews.get(envelope.turnId);
          deferredPreviews.delete(envelope.turnId);
          if(target) void openPreview(target.sessionId,target.id).catch(function unavailable(){changed(target.sessionId);});
        }
        const live = owned.get(envelope.sessionId);
        if (live?.id === envelope.turnId) {
          live.presentation = reducePresentationInput(live.presentation, { kind: "runtime_event", envelope:projectToolEnvelope(envelope) });
          if(live.child)project(live,envelope.event);
          const pause=live.pauseAfterRecord, event=envelope.event;
          if(pause && event.type==="input_consumed"){
            const row=(await runtime.inbox.list({sessionId:envelope.sessionId})).find(function same(i){return i.inputId===event.inputId && i.turnId===live.id && i.clientMessageId===pause.requestId;});
            if(row)pause.consumed=true;
          }
          if(pause?.consumed && !live.stopping && event.type==="tool_result" && event.result.status==="success" && (event.toolName==="edit_file" || event.toolName==="write_file")){
            const mutations=await runtimePorts.fileMutationStore.listBySession(envelope.sessionId);
            const written=mutations.some(function requested(m){return m.turnId===live.id && m.toolCallId===event.callId && m.status==="applied" && !m.undoneBy && (pause.content.includes(m.path) || pause.content.includes("小本本") && /(?:^|[\\/])Runbook[^/\\]*\.md$/i.test(m.path) || pause.content.includes("台账") && /(?:台账|ledger)/i.test(m.path));});
            if(written){
              pause.written=true;live.stopping=true;live.feedback="正在停止";live.controller.abort();
              // 先归还事件写入，再等待原执行流；在 sink 内等待自身会死锁。
              queue=queue.then(async function finish(){if(owned.get(envelope.sessionId)===live)await stop(envelope.sessionId,live,"prompt");}).catch(function pending(){live.feedback="停止结果尚未确认";changed(envelope.sessionId);});
            }
          }
        }
        const phase=terminalPhase(envelope.event);
        changed(envelope.sessionId,phase?{turnId:envelope.turnId,phase}:undefined);
      } } };
    },
  });
  runtime = await root.createRuntime(workspaceRoot);
  projectId = (await runtime.projects.list()).find(function match(p) { return p.workspaceRoot === workspaceRoot; })?.id;
  if(projectId) root.bindThreadsProject(projectId);
  const workspaceId=createNodeWorkspaceId(workspaceRoot);
  runner=createNodeThreadRunner({
    runtime, ports:runtimePorts,
    delivery:createThreadDeliveryService(runtimePorts,runtimePorts.threadStore,{
      workspaceId, stateRootId:createNodeStateRootId(stateRoot), executionHost:"desktop-work-v1", ownerId:"desktop:"+workspaceId+":"+process.pid,
    }),
    async onTurnStarted({threadId,turnId,prompt}) {
      await writeSession(async function recordPrompt(){
      const session=await runtime.sessions.get(threadId);
      if(!session || !belongs(session))return;
      const message:Message={id:randomUUID(),role:"assistant",turnId,content:"",createdAt:Date.now()};
      owned.set(threadId,{child:true,id:turnId,message,line:line(message),presentation:createPresentationState(),controller:new AbortController(),running:true,saved:false});
      const records=(session.presentation ??= {messages:[]}).messages;
      if(!records.some(function same(m){return m.id===prompt.messageId;})){
        records.push({id:prompt.messageId,role:"user",content:prompt.content,createdAt:Date.now(),...(prompt.from.kind==="thread"?{origin:{kind:"thread" as const,threadId:prompt.from.threadId}}:{})});
        await runtime.sessions.save(session);
      }
      changed(threadId);
      });
    },
    /** 同一原回合重新取得执行权后，按原消息身份重建投影；不重复插入派发提示。 */
    async onTurnResumed({threadId,turnId}){
      const session=await runtime.sessions.get(threadId);
      if(!session || !belongs(session))return;
      const prior=session.presentation?.messages.find(function assistant(m){return m.role==="assistant" && m.turnId===turnId;});
      const message:Message={id:prior?.id??randomUUID(),role:"assistant",turnId,content:"",createdAt:prior?.createdAt??Date.now()};
      const resumed:Live={child:true,resumedChild:true,id:turnId,message,line:line(message),presentation:createPresentationState(),controller:new AbortController(),running:true,saved:false};
      for(const envelope of await root.readSessionEvents(threadId)){
        if(envelope.turnId!==turnId)continue;
        resumed.presentation=reducePresentationInput(resumed.presentation,{kind:"runtime_event",envelope:projectToolEnvelope(envelope)});
        project(resumed,envelope.event);
      }
      resumed.interaction=undefined;resumed.feedback=undefined;
      owned.set(threadId,resumed);changed(threadId);
    },
    async onTurnSettled({threadId,turnId}) {
      const live=owned.get(threadId);
      if(live?.child && live.id===turnId){
        live.running=false;
        scheduleApprovalExpiry(threadId,live);
        if(!live.interaction && !live.stopping){if(live.resumedChild)await persist(threadId,live,true);else await recordChild(threadId,turnId);live.saved=true;}
      }
      changed(threadId);
    },
  });
  await runner.start();
  return root;
}

const deferredPreviews = new Map<string,{sessionId:string;id:string}>();
/** 使用宿主签发的预览引用取回导航地址，浏览器只收到已校验结果。 */
async function openPreview(sessionId:string, id:string) { const nav=await previews.resolveNavigation({sessionId,previewId:id});await navigatePreview(nav.navigationUrl,sessionId); }
/** 完成的协作轮从同一 transcript 恢复助手消息。 */
async function recordChild(sessionId:string,id:string) {
  const session=await runtime.sessions.get(sessionId); if(!session || !belongs(session))return;
  const records=(session.presentation??={messages:[]}).messages;
  if(records.some(function same(m){return m.turnId===id && m.role==="assistant";})) return;
  const message:Message={role:"assistant",id:randomUUID(),turnId:id,content:"",createdAt:Date.now()};
  const turn:Live={id,message,line:line(message),running:false,saved:false,controller:new AbortController(),presentation:createPresentationState()};
  for(const e of await runtimePorts.transcriptStore.getEvents(sessionId)) if(e.turnId===id)project(turn,e.event);
  await persist(sessionId,turn,true);
}
/** 所有读取及变更均校验受信 Project 与普通会话身份。 */
function belongs(s: Session) { return !!projectId && s.projectId === projectId && s.productMode !== "chat" && !s.managedExecution; }

/** 发送轻量失效通知；正文只由已订阅该聊天的页面读取。 */
/** 终态来自持久化的新事件，读取旧会话时不生成提醒。 */
function terminalPhase(event:AgentEvent):WorkTurnIndicator["phase"]|undefined{
  if(event.type==="turn_completed")return "success";
  if(event.type==="turn_failed")return "failure";
  if(event.type==="turn_interrupted")return "interrupted";
  if(event.type==="turn_limit_reached")return "limit_reached";
}
/** 协作会话创建即出现在导航；终态与活动状态保留同一个回合身份。 */
function changed(sessionId:string,terminal?:Pick<WorkTurnIndicator,"turnId"|"phase">){
  const live=owned.get(sessionId);
  const running=!!live?.running && !live.interaction && !live.controller.signal.aborted && (live.child || live.presentation.executionByTurn?.[live.id]?.runningSince!==undefined);
  reply({changed:sessionId,running,activeTurnId:running?live.id:undefined,terminal,awaitingApproval:live?.interaction?.kind==="approval",awaitingAnswer:live?.interaction?.kind==="question"});
}

/** 按精确 Session/Turn/call 匹配已落盘创建，读取当时的内容寻址快照，绝不读取当前文件。 */
async function restoreCreationDiffs(sessionId:string,states:Map<string,AgentPresentationState>) {
  const missing = new Map<string,ToolCallItem>();
  for(const state of states.values())for(const item of state.items){
    if(item.kind==="tool_call" && (item.toolName==="write_file" || item.toolName==="edit_file") && item.state==="completed" && !item.diff && item.target)
      missing.set(JSON.stringify([item.turnId,item.callId]),item);
  }
  const applied=new Map<string,Map<string,string>>();
  for(const mutation of await runtimePorts.fileMutationStore.listBySession(sessionId)){
    if(mutation.sessionId!==sessionId || mutation.status!=="applied" || mutation.operation==="undo" || mutation.path.startsWith("ext:"))continue;
    const label=mutationLabel(mutation.path);
    if(!label)continue;
    const names=applied.get(mutation.turnId)??new Map<string,string>();
    const known=states.get(mutation.turnId)?.items.find(function match(i):i is ToolCallItem{return i.kind==="tool_call" && i.callId===mutation.toolCallId;});
    names.set(known?.target??label,mutation.path);applied.set(mutation.turnId,names);
    const key=JSON.stringify([mutation.turnId,mutation.toolCallId]);
    const item=missing.get(key);
    if(!item || mutation.afterRef && mutation.afterRef!==mutation.afterSha)continue;
    if(mutation.operation!=="create" || mutation.beforeSha!==null){
      item.diff={files:1,added:typeof item.metrics?.addedLines==="number"?item.metrics.addedLines:undefined,removed:typeof item.metrics?.removedLines==="number"?item.metrics.removedLines:undefined,text:"已记录文件变更，可在 Changes 查看",truncated:true};
      continue;
    }
    const bytes=mutation.afterRef ? await runtimePorts.fileMutationStore.getBlob(mutation.afterRef) : null;
    const text=bytes?.toString("utf8").replace(/\r\n/g,"\n");
    const added=text!==undefined ? (text.match(/\n/g)?.length??0)+Number(!!text && !text.endsWith("\n")) : item.metrics?.addedLines;
    if(typeof added!=="number"){item.diff={files:1,text:"已记录创建；历史缺少完整文本快照",truncated:true};continue;}
    const heading="--- /dev/null\n+++ b/"+item.target+"\n@@ -0,0 +1,"+added+" @@";
    const preview=text===undefined ? "创建时的内容快照不可用" : redactPresentationText(text).replace(/\n$/,"").split("\n").map(function addition(line){return "+"+line;}).join("\n");
    const truncated=preview.length>8192;
    item.diff={files:1,added,removed:0,truncated,text:heading+(added?"\n"+preview.slice(0,8192):"")+(truncated?"\n…[diff 已截断]":"")};
    missing.delete(key);
  }
  return applied;
}
/** 只读 Core 事实；缺少可信历史或存在其他宿主的活动/等待时禁止提交。 */
async function blocked(s: Session, records?:Awaited<ReturnType<RuntimePorts["turnStore"]["list"]>>,events?:AgentEventEnvelope[],fact?:{summary:Awaited<ReturnType<AgentRuntime["turns"]["getExecutionState"]>>}) {
  const summary = fact ? fact.summary : await runtime.turns.getExecutionState({ sessionId: s.id });
  if (summary?.executionHost && summary.executionHost !== "desktop-work-v1") return "此会话已绑定协作宿主，只能查看历史。";
  if (summary && (summary.execution !== "inactive" || summary.waiting || !summary.result)) return "原任务仍在运行、等待交互或状态未确认。请到原宿主处理。";
  // Core getState 会迁移旧 checkpoint。观察只读相同来源字段，发送另由 Core 权威门再次校验。
  const turns = records??await runtimePorts.turnStore.list(s.id);
  const ids = new Set(turns.map(function identity(t) { return t.id; }));
  const checkpoint = await runtimePorts.checkpointStore.getLatest(s.id);
  if (turns.some(function restricted(t) { return t.frozenRunConfig?.workContextVersion !== 1 || t.frozenRunConfig.capabilityCeiling?.productMode !== "work"; })
    || checkpoint && !ids.has(checkpoint.turnId)
    || (events??await runtimePorts.transcriptStore.getEvents(s.id)).some(function orphan(e) { return !ids.has(e.turnId); })
    || !turns.length && s.workContextVersion !== 1 && (s.presentation?.messages?.length || s.presentation?.compactions?.length)) return "此历史仅可查看，请新建对话。";
}

/** 用 Web 的 answer_reset / tool-call 语义保留过程正文，最终正文独立保存。 */
function project(live: Live, raw: AgentEvent) {
  const e = sanitizeEventForExternal(raw);
  const m = live.message;
  if (e.type === "answer_delta") m.content += e.delta;
  if (e.type === "ui_document") m.content += "\n" + e.document.fallbackText;
  if (e.type === "answer_reset") {
    if (m.content.trim()) (m.turnSegments ??= []).push({ id: randomUUID(), content: m.content, processSteps: m.processSteps ?? [] });
    m.content = ""; m.processSteps = [];
  }
  if (e.type === "answer_discard") m.content = "";
  if (e.type === "tool_started" || e.type === "tool_result" || e.type === "reasoning_summary") {
    const stage = e.type === "reasoning_summary" ? randomUUID() : e.callId;
    const message = e.summary || (e.type === "reasoning_summary" ? "" : e.toolName);
    const steps = m.processSteps ??= [];
    const prior = steps.find(function match(step) { return step.stage === stage; });
    if (prior) prior.message = message; else if (message) steps.push({ stage, message });
  }
  if (e.type === "approval_required") {
    const a = e.result.approval, d = a.display;
    const isolation=d?.hostExecution ? "Windows 宿主执行：批准后以当前用户权限运行，未启用沙箱隔离。" : d?.executionMode==="unisolated" ? "以当前用户权限运行，未启用沙箱隔离。" : "";
    const command=d && "commandDetail" in d && typeof d.commandDetail==="string"?d.commandDetail:d?.actionPreview;
    const fields=[["工具",e.toolName],["原因",a.reason],["操作",d?.operation],["目标",d?.resource],["预览",command && redactPresentationText(command)],["工作目录",d?.cwd],["风险",d?.risk],["执行环境",isolation]].flatMap(function present([name,value]){return name && value?[{name,value}]:[];});
    live.interaction={kind:"approval",expiresAt:a.expiresAt,projectBuild:a.constraint?.startsWith("cmd:vite:v1:"),id:a.approvalId,label:fields.map(function field(f){return f.value;}).join("\n"),fields,decisions:d?.allowedDecisions ?? a.allowedDecisions ?? ["allow_once","deny"]};
  }
  if (e.type === "question_required") live.interaction = { kind: "question", id: e.requestId, questions: e.questions };
  if (e.type === "turn_failed") live.feedback = "执行失败：" + (e.errorCode==="CONTEXT_COMPACTION_FAILED"?(e.error?.startsWith("compact ")?e.error:"上下文摘要未完成，原历史已保留。可用 /compact 重试。"):e.errorCode || "请检查模型配置后重试");
  if (e.type === "turn_limit_reached") live.feedback = "已达到本轮执行上限";
  if (e.type === "turn_interrupted" && !live.stopping) live.feedback = "本轮已停止";
  live.line = timeline(live.presentation,live.id,line(m));
}

/** 在 Core 已取得 lease 并登记此 Turn 后合并展示记录；被拒的跨端启动不改旧会话。 */
let sessionWrites:Promise<unknown> = Promise.resolve();
/** 串行化读改写，防止自动保存覆盖并发改名与会话默认配置。 */
function writeSession<T>(change:()=>Promise<T>) {
  const result=sessionWrites.then(change);
  sessionWrites=result.catch(function release(){});
  return result;
}
/** 持久化单次投递或最终消息。 */
function persist(sessionId:string,live:Live,final:boolean) {
  return writeSession(function commit(){return persistMessages(sessionId,live,final);});
}
/** 在写入队列内重新读取最新 Session 并合并消息。 */
async function persistMessages(sessionId: string, live: Live, final: boolean) {
  const turn = await runtimePorts.turnStore.get(live.id);
  if (turn?.sessionId !== sessionId) return false;
  const s = await runtime.sessions.get(sessionId);
  if (!s || !belongs(s) || s.activeTurnId && s.activeTurnId !== live.id) throw new Error("WORK_OWNERSHIP_DENIED");
  const entries = (s.presentation ??= { messages: [] }).messages;
  let dirty = false;
  if (live.prompt && !entries.some(function same(m) { return m.id === live.prompt!.id; })) {
    entries.push(live.prompt); dirty = true;
    if(live.pins)s.presentation!.pinnedSkills=live.pins;
    if (!s.title || entries.length===1 && s.title === "新对话") s.title = live.prompt.content.slice(0,32);
  }
  if(final) for(const input of await runtime.inbox.list({sessionId})) {
    if(input.turnId!==live.id || input.status!=="consumed" || input.delivery!=="steer")continue;
    const id="input:"+input.inputId;if(entries.some(function known(m){return m.id===id;}))continue;
    const seq=live.anchors?.get(input.inputId);
    const prompt:Message={id,role:"user",...(seq===undefined?{}:{inputAnchor:{turnId:live.id,seq}}),fileMentions:input.fileMentions,filePrompt:input.displayContent!==undefined,content:input.displayContent??input.content,skillRefs:input.selectedSkills.map(function ref(k){return k.skillRef;}),skillMentions:mentionsIn(input.selectedSkills),attachments:input.attachments.flatMap(function stored(a){return a.relativePath?[{id:a.id,name:a.name,mimeType:a.mimeType,relativePath:a.relativePath}]:[];}),createdAt:Date.parse(input.createdAt),...(input.origin?.kind==="thread"?{origin:{kind:"thread" as const,threadId:input.origin.threadId}}:{})};entries.push(prompt);dirty=true;
  }
  if (final) {
    const prior=entries.findIndex(function same(m){return m.role==="assistant" && m.turnId===live.id;});
    const message={...live.message,content:[live.message.content,live.feedback].filter(Boolean).join("\n")};
    if(prior<0)entries.push(message);
    else if(entries[prior].id===message.id)entries[prior]=message;
    dirty=true;
  }
  if (dirty) await runtime.sessions.save(s);
  return true;
}

/** Worker 消费完整事件流，结束后再合并最新 Session，避免 Core 的终态写回覆盖投影。 */
async function execute(sessionId: string, live: Live, stream: AsyncIterable<AgentEvent>, submitted?: Interaction) {
  let owner:ReturnType<typeof runner.registerExecution>|undefined;
  try {
    owner=runner.registerExecution({threadId:sessionId,turnId:live.id,cancel:function cancel(){live.controller.abort();}});
    let first = true;
    for await (const e of stream) {
      if (first) { first = false; owner.activate(); await persist(sessionId, live, false); }
      project(live, e); changed(sessionId);
    }
  } catch (e) {
    live.feedback = safeError(e);
    if (submitted && !live.controller.signal.aborted) {
      const fact = await runtime.turns.getExecutionState({ sessionId, turnId: live.id }).catch(function unknown() { return null; });
      const a = fact?.interaction?.approval?.event;
      const key = a?.type === "approval_required" ? a.result.approval.approvalId : fact?.interaction?.requestId;
      if (fact?.execution === "inactive" && fact.interaction?.state === "decided" && key === submitted.id) {
        live.interaction = { kind: "retry", id: key };
        live.feedback = "决定已保存，继续执行失败。可重试本次继续。";
      }
    }
  } finally {
    try {
      if(live.pauseAfterRecord && !live.interaction && !live.stopping){
        const fact=await runtime.turns.getExecutionState({sessionId,turnId:live.id});
        if(live.pauseAfterRecord.written && fact?.execution==="inactive" && !fact.waiting && fact.result==="completed" && !await runtime.jobs.hasActiveJobs(sessionId)){live.message.content="任务已停止";live.message.stopSource="prompt";}
        else {live.message.content="";live.feedback=live.pauseAfterRecord.written?"停止结果尚未确认":"回合已结束，指定记录的写入尚未确认。";}
      }
      const final = !live.interaction && !live.stopping;
      live.saved = await persist(sessionId,live,final) && final;
    } catch { live.feedback = "回复保存失败，请保留当前页面。"; }
    owner?.release();live.running = false; changed(sessionId);
    scheduleApprovalExpiry(sessionId,live);
    if(live.saved && !live.stopping && !live.pauseAfterRecord && !live.feedback && !live.controller.signal.aborted) queue=queue.then(async function next(){if(owned.get(sessionId)!==live)return;const fact=await runtime.turns.getExecutionState({sessionId,turnId:live.id});if(fact?.result!=="completed")return;
      const nextQueue={sessionId,queueOnly:true};
      const input=await runtime.inbox.claimNext(nextQueue);if(!input)return;
      const id=randomUUID(),refs=await Promise.all(input.attachments.map(async function read(a){return (await images.read({sessionId,id:a.id})).image;}));
      if(await runtime.inbox.consume({sessionId,inputId:input.inputId,turnId:id})) start(sessionId,id,input.inputId,input.displayContent??input.content,refs,input.selectedSkills.filter(function valid(k){return k.skillId && k.contentHash;}).map(function skill(k){return {skillId:k.skillId!,contentHash:k.contentHash!};}),true,undefined,mentionsIn(input.selectedSkills),input.selectedSkills.map(function ref(k){return k.skillRef;}),undefined,undefined,input.content,input.displayContent!==undefined,input.fileMentions);
    }).catch(function failed(){live.feedback="排队输入启动失败";changed(sessionId);});
  }
}

/** 取消绑定的本地执行，并复查原 Turn、checkpoint 和会话已停止。 */
async function stop(sessionId: string, live: Live, source?:"manual"|"prompt") {
  live.stopping=true;live.feedback="正在停止";changed(sessionId);
  live.controller.abort();
  if(live.child && live.running)await runtime.turns.cancel({sessionId,turnId:live.id});
  if(live.child){const deadline=Date.now()+2000;while(live.running && Date.now()<deadline)await delay(25);}
  else await Promise.race([live.settled, delay(2000)]);
  if(live.running){
    // 长调用稍后真正退出时复核同一回合，及时回报仍在停止并允许用户重查。
    if(source && live.settled && !live.finishStop){
      live.finishStop=true;
      void live.settled.then(async function verify(){if(owned.get(sessionId)===live && live.stopping)await stop(sessionId,live,source);}).catch(function pending(){live.feedback="停止结果尚未确认";changed(sessionId);});
    }
    throw new Error("WORK_STOP_PENDING");
  }
  const target = { sessionId, turnId: live.id };
  const before = await runtime.turns.getExecutionState(target);
  if (before?.execution !== "inactive") throw new Error("WORK_STOP_PENDING");
  if (before.waiting) {
    const interaction = before.interaction;
    const approval = interaction?.approval?.event;
    const id = approval?.type === "approval_required" ? approval.result.approval.approvalId : interaction?.requestId;
    if (!id || id !== live.interaction?.id) throw new Error("WORK_OWNERSHIP_DENIED");
    await runtime.turns.cancel(target);
  }
  const after = await runtime.turns.getExecutionState(target);
  if (after?.turnId !== live.id || after.execution !== "inactive" || !after.result || after.waiting) throw new Error("WORK_STOP_PENDING");
  const record = await runtimePorts.turnStore.get(live.id);
  const checkpoint = await runtimePorts.checkpointStore.getLatest(sessionId);
  const session = await runtime.sessions.get(sessionId);
  if (!session || session.activeTurnId || record?.sessionId !== sessionId
    || after.result === "interrupted" && (record.status !== "interrupted" || session.status !== "interrupted" || checkpoint?.turnId !== live.id || !["interrupted","interrupted_recoverable"].includes(checkpoint.status))) throw new Error("WORK_STOP_PENDING");
  // 活动作业仍属于这个回合时，等待它实际退出，不能把主流结束当成整项任务已停。
  const jobs=jobsOf(sessionId);
  for(const job of await runtimePorts.jobStore.listBySession(sessionId)){
    if(job.turnId!==live.id || !["starting","running","stopping"].includes(job.status))continue;
    await jobs.stop({jobId:job.id,source:"host"});
    if(["starting","running","stopping"].includes((await jobs.read({jobId:job.id})).job.status))throw new Error("WORK_STOP_PENDING");
  }
  live.interaction = undefined; live.continuation = undefined;
  live.feedback = after.result === "interrupted" ? "本轮已停止" : "本轮已结束";
  if(source && (after.result==="interrupted" || source==="prompt" && live.pauseAfterRecord?.written && after.result==="completed")){
    live.message.stopSource=source;
    if(source==="prompt"){live.message.content="";live.feedback="任务已停止";}
    const lastInput=(await runtime.inbox.list({sessionId})).at(-1);
    if(source==="manual" && lastInput?.status==="pending" && lastInput.origin?.kind!=="thread" && (lastInput.turnId===live.id || !lastInput.turnId && Date.parse(lastInput.createdAt)>=record!.startedAt))live.message.editableInputId=lastInput.inputId;
    else if(source==="manual" && live.prompt && !live.prompt.origin && (!lastInput || lastInput.turnId!==live.id && Date.parse(lastInput.createdAt)<record!.startedAt))live.message.editablePromptId=live.prompt.id;
  }
  live.stopping=false;
  if (!live.saved) live.saved = await persist(sessionId,live,true);
  changed(sessionId);
}

/** 检查删除影响；外部 owner 或未知活动只允许保留入口，绝不代其取消。 */
async function activity() {
  const targets: string[] = [];
  let jobsActive = false, foreign = false;
  for (const s of (await runtime.sessions.list()).filter(belongs)) {
    if (await runtime.jobs.hasActiveJobs(s.id)) jobsActive = true;
    const live = owned.get(s.id);
    const view = await runtime.turns.getExecutionState({ sessionId: s.id });
    if (live?.running || live?.interaction) targets.push(s.id);
    else if (view && (view.execution !== "inactive" || view.waiting)) foreign = true;
  }
  return { targets, jobsActive, foreign };
}

/** 所有直接与排队启动共用一条真实 Turn 链路。 */
function start(sessionId:string,id:string,requestId:string,content:string,refs:SessionImageRef[],activeSkills:StartTurnInput["activeSkills"],queued=false,pins?:Live["pins"],skillMentions?:WorkSkillMention[],skillRefs?:string[],taskContinuationOf?:string,previousTurnId?:string,modelContent=content,filePrompt?:boolean,fileMentions?:WorkLine["fileMentions"]) {
  const prompt:Message={id:requestId,turnId:id,filePrompt,fileMentions, role:"user",content,skillMentions,skillRefs,createdAt:Date.now(),attachments:refs.map(function ref({id,name,mimeType,relativePath}){return {id,name,mimeType,relativePath};})};
  const message:Message={id:randomUUID(),role:"assistant",turnId:id,taskContinuationOf,content:"",createdAt:Date.now()};
  const turn:Live={prompt,pins,presentation:createPresentationState(),id,message,line:line(message),controller:new AbortController(),running:true,saved:false};
  owned.set(sessionId,turn);
  turn.settled=execute(sessionId,turn,runtime.turns.start({sessionId,turnId:id,content:modelContent,activeSkills,continuity:queued?{source:"claimed_queue"}:previousTurnId?{source:"explicit_continuation",previousTurnId}:undefined,signal:turn.controller.signal,
    messages:refs.length?[{role:"user",content:[{type:"text",text:modelContent},...refs.map(function image(i){return {type:"image-ref" as const,id:i.id,sha256:i.sha256,width:i.width,height:i.height};})]}]:undefined}));
  changed(sessionId);
}
/** 详情卡和分叉读取相同的版本化文件变更。 */
async function savedPatch(sessionId:string,turnId:string,events:readonly import("@autopilot-agent/core").AgentEventEnvelope[]){
    let state=createPresentationState();
    const recorded=new Map<string,string>();
    for(const envelope of events){
      if(envelope.sessionId!==sessionId || envelope.turnId!==turnId)continue;
      state=reducePresentationInput(state,{kind:"runtime_event",envelope:projectToolEnvelope(envelope)});
      const e=envelope.event;
      if(e.type==="tool_result" && e.toolName==="edit_file" && e.diff && e.result.status==="success")recorded.set(e.callId,e.diff);
    }
    const calls=selectToolCalls(state,turnId).map(function recordedPatch(call){
      const text=recorded.get(call.callId);
      if(!text || text.length<=(call.diff?.text?.length??0))return call;
      return {...call,diff:{...call.diff,text:redactPresentationText(text),truncated:text.includes("[diff 已截断]")}};
    });
    return readTurnPatch(runtimePorts.fileMutationStore,sessionId,turnId,calls);
}
/** 从历史回答读取可展示的选项和补充文字。 */
async function readAnswers(sessionId:string,turnId:string,requestId:string){
    const record=await runtimePorts.userQuestionStore.getRequest({sessionId,turnId,requestId});
    return (record?.answer?.answers??[]).map(function answer(item){return [...item.selected,...(item.custom?[item.custom]:[])].join("；");});
}
/** 在 Core 原子落盘前，将源会话可见的终态与过程绑定到子消息，不保存可执行入口。 */
async function freezeDesktopHistory(snapshot:WorkForkSnapshot,sourceRows:readonly Message[]){
  const session=await runtime.sessions.get(snapshot.sourceSessionId);
  if(!session || !belongs(session))throw new Error("WORK_OWNERSHIP_DENIED");
  const view=await readWorkView(session,owned.get(session.id));
  await freezeWorkHistory(runtimePorts,snapshot,sourceRows,{lines:view.messages,patch:savedPatch});
}
/** 后台会话到点也刷新侧栏，已换代的定时器自动失效。 */
function scheduleApprovalExpiry(sessionId:string,live:Live){
  const card=live.interaction;
  if(card?.kind!=="approval" || !card.expiresAt)return;
  setTimeout(function expire(){
    if(owned.get(sessionId)===live && live.interaction===card)void syncApproval(sessionId,live).catch(function retry(){changed(sessionId);});
  },Math.max(0,Date.parse(card.expiresAt)-Date.now())).unref();
}

/** 依据当前回合和 Core 的同一审批 ID 收起失效卡。 */
async function syncApproval(sessionId:string,live:Live){
  const card=live.interaction;
  if(live.running || (card?.kind!=="approval" && card?.kind!=="expired"))return;
  const fact=await runtime.turns.getExecutionState({sessionId});
  if(live.interaction!==card || live.running || fact?.interaction?.state==="unconfirmed")return;
  const event=fact?.interaction?.approval?.event;
  if(fact?.turnId===live.id && event?.type==="approval_required" && event.result.approval.approvalId===card.id){
    if(fact.interaction?.state==="pending")return;
    if(fact.interaction?.state==="expired"){
      if(card.kind==="expired")return;
      live.interaction={kind:"expired",id:card.id,reissue:!live.child};
      changed(sessionId);return;
    }
  }
  live.interaction=undefined;changed(sessionId);
}

/** 组合历史与当前宿主交互快照。 */
async function readWorkView(s:Session,live:Live|undefined,checkForks=false):Promise<WorkView>{
    const root=await ready;
    if(live)await syncApproval(s.id,live);
    const stored = s.presentation?.messages ?? [];
    const messages = stored.filter(function visible(m){return !live || live.saved || m.role!=="assistant" || m.turnId!==live.id;}).map(line);
    if (live?.prompt && !stored.some(function visible(m) { return m.id === live.prompt!.id; })) messages.push(line(live.prompt));
    // steer 已被消费时作为用户消息呈现；完成写回后以同一 inputId 去重，队列由下一轮自己的 prompt 展示。
    const inbox=new Map((await runtime.inbox.list({sessionId:s.id})).map(function key(i){return [i.inputId,i];}));
    // 直接暂停由宿主接管，没有 Core 消费事件；沿用用户提交时的本轮锚点。
    for(const entry of stored as Message[])if(entry.stopPrompt && entry.inputAnchor && entry.id.startsWith("input:")){
      const inputId=entry.id.slice(6);
      inbox.set(inputId,{sessionId:s.id,inputId,turnId:entry.inputAnchor.turnId,delivery:"steer",status:"consumed",content:entry.content,createdAt:new Date(entry.createdAt).toISOString(),attachments:[],selectedSkills:[]});
    }
    for(const input of inbox.values()){
      if(input.status!=="consumed")continue;
      const id="input:"+input.inputId;
      const existing=messages.find(function same(m){return m.role==="user" && (m.id===id || input.delivery==="queue" && m.id===input.inputId);});
      const skillRefs=input.selectedSkills.map(function ref(k){return k.skillRef;});
      const attachments=input.attachments.map(function image(a){return {id:a.id,name:a.name};});
      if(existing){existing.fileMentions??=input.fileMentions;existing.sourceThread??=input.origin?.kind==="thread"?input.origin.threadId:undefined;existing.skillRefs??=skillRefs;if(!existing.skillMentions?.length)existing.skillMentions=mentionsIn(input.selectedSkills);if(!existing.images?.length)existing.images=attachments;continue;}
      if(input.delivery==="queue" && !input.selectedSkills.some(function positioned(k:{skillRef:string;mention?:{start:number}}){return !!k.mention;}))continue;
      const index=messages.findIndex(function answer(m){return m.role==="assistant" && m.turnId===input.turnId;});
      messages.splice(index<0?messages.length:index,0,{id,role:"user",fileMentions:input.fileMentions,filePrompt:input.displayContent!==undefined,content:input.displayContent??input.content,skillRefs,skillMentions:mentionsIn(input.selectedSkills),images:attachments,sourceThread:input.origin?.kind==="thread"?input.origin.threadId:undefined});
    }
    // 历史重开按持久事件还原安全的工具时间线；运行中的自己的 Turn 直接复用内存投影。
    const events = await root.readSessionEvents(s.id);
    const createRequests=new Map<string,string>();
    const childIds=new Set<string>();
    const states = new Map<string, AgentPresentationState>();
    const compactions=new Map<string,Set<number>>();
    const completedAt = new Map<string,number>();
    const anchors=new Map<string,InputRow[]>();
    for(const input of inbox.values()){
      if(process.argv[3]!=="ordered-inputs" || input.delivery!=="steer" || !input.turnId || input.status!=="consumed")continue;
      const saved=(stored.find(function prompt(m){return m.id==="input:"+input.inputId;}) as Message|undefined)?.inputAnchor;
      const seq=live?.id===input.turnId ? live.anchors?.get(input.inputId)??saved?.seq : saved?.turnId===input.turnId?saved.seq:undefined;
      if(seq!==undefined){const key=input.turnId+":"+seq;const entries=anchors.get(key)??[];entries.push(input);anchors.set(key,entries);}
    }
    for (const envelope of events) {
      const event=envelope.event;
      if(event.type==="tool_result" && event.toolName==="create_thread" && event.result.status==="success"){
        createRequests.set(createHash("sha256").update(JSON.stringify(["create_thread",event.callId])).digest("hex"),envelope.turnId);
        const output=event.result.output as {threadId?:unknown}|null;
        if(typeof output?.threadId==="string" && /^[\w-]{1,160}$/.test(output.threadId))childIds.add(output.threadId);
      }
      if(envelope.event.type==="turn_started")completedAt.delete(envelope.turnId);
      if(["turn_completed","turn_failed","turn_limit_reached","turn_interrupted"].includes(envelope.event.type)) completedAt.set(envelope.turnId,Date.parse(envelope.timestamp));
      const prior = states.get(envelope.turnId) ?? createPresentationState();
      let anchored=prior;
      for(const input of anchors.get(envelope.turnId+":"+(envelope.seq-1))??[])anchored=locateInput(anchored,envelope.turnId,input,envelope.seq-1);
      let next=reducePresentationInput(anchored,{kind:"runtime_event",envelope:projectToolEnvelope(envelope)});
      if(process.argv[3]==="ordered-inputs" && envelope.event.type==="input_consumed"){
        const input=inbox.get(envelope.event.inputId);
        if(input?.turnId===envelope.turnId && input.delivery==="steer" && !next.items.some(function located(i){return i.kind==="input_notice" && i.inputId===input.inputId && !!i.position;}))next=locateInput(next,envelope.turnId,input,envelope.seq);
      }
      if(envelope.event.type==="context_usage_updated" && envelope.event.manualCompacted){
        const sequences=compactions.get(envelope.turnId)??new Set<number>();
        sequences.add(envelope.seq);compactions.set(envelope.turnId,sequences);
      }
      states.set(envelope.turnId,next);
    }
    const applied=await restoreCreationDiffs(s.id,states);
    for (const m of messages) if (m.role === "assistant" && m.turnId) {
      const state = states.get(m.turnId) ?? (m.turnId === live?.id ? live.presentation : undefined);
      if (state) timeline(state,m.turnId,m,inbox);
    }
    // Web 的中断/等待可能尚无最终消息。只投影原 Turn 的安全事件，不恢复交互。
    const execution=!live || !live.running && !live.interaction ? {summary:await runtime.turns.getExecutionState({sessionId:s.id})} : undefined;
    if (!live) {
      const summary=execution?.summary;
      if (summary && !s.presentation?.messages?.some(function recorded(m) { return m.turnId === summary.turnId && m.role === "assistant"; })) {
        const m: Message = { role: "assistant", content: "", id: summary.turnId, createdAt: 0 };
        const past: Live = { presentation: createPresentationState(), id: summary.turnId, controller: new AbortController(), running: false, saved: false, line: line(m), message: m };
        for (const envelope of events) if (envelope.turnId === summary.turnId) project(past,envelope.event);
        const historyLine = timeline(states.get(summary.turnId) ?? past.presentation, summary.turnId, line(m),inbox);
        if (historyLine.content || historyLine.steps?.length || historyLine.process?.length || historyLine.todo?.todos.length || historyLine.status || past.feedback || past.interaction) {
          historyLine.steps?.push(...[past.feedback, past.interaction ? "此回合曾请求人工操作" : undefined].filter(function present(x): x is string { return !!x; }));
          messages.push(historyLine);
        }
      }
    }
    if(live && !live.saved)live.line=timeline(states.get(live.id)??live.presentation,live.id,line(live.message),inbox);
    if(live?.interaction?.kind==="expired"){
      if(live.line.status==="等待审批")live.line.status="审批已过期";
      const step=live.line.process?.slice().reverse().find(function pending(s){return s.approval && s.label.endsWith(" · 等待审批");});
      if(step)step.label=step.label.replace("等待审批","审批已过期");
    }
    const records=await runtimePorts.turnStore.list(s.id);
    for(const record of records){
      if(record.status!=="completed" || messages.some(function assistant(m){return m.role==="assistant" && m.turnId===record.id;}))continue;
      const state=states.get(record.id);
      if(!state)continue;
      const row=timeline(state,record.id,{id:record.id,role:"assistant",turnId:record.id,content:""},inbox);
      const promptIndex=messages.findIndex(function prompt(m){return m.role==="user" && m.turnId===record.id;});
      if(promptIndex<0)messages.push(row);else messages.splice(promptIndex+1,0,row);
    }
    const turnRecords=new Map(records.map(function key(t){return [t.id,t];}));
    const children=new Map<string,NonNullable<WorkLine["createdThreads"]>>();
    const candidates=childIds.size===createRequests.size
      ? await Promise.all([...childIds].map(function child(id){return runtime.sessions.get(id);}))
      : await runtime.sessions.list();
    for(const child of candidates){
      if(!child)continue;
      const origin=child.creationSource;
      if(!belongs(child) || origin?.actor.kind!=="thread" || origin.actor.threadId!==s.id || createRequests.get(origin.requestId)!==origin.actor.turnId)continue;
      const rows=children.get(origin.actor.turnId)??[];
      const answer=child.presentation?.messages?.slice().reverse().find(function final(m){return m.role==="assistant" && m.content.trim();});
      rows.push({id:child.id,title:child.title||"协作会话",summary:answer?redactPresentationText(answer.content.slice(0,240)).replace(/\s+/g," ").slice(0,140):"已创建协作会话"});
      children.set(origin.actor.turnId,rows);
    }
    const embedded=new Set<string>();
    for(const message of [...messages,...(live && !live.saved ? [live.line] : [])]){
      if(message.role==="assistant" && message.turnId)for(const filePath of applied.get(message.turnId)?.keys()??[]){
        const files=message.diff??=[];
        if(!files.some(function same(f){return f.filePath===filePath;}))files.push({filePath,diffText:"已记录文件变更，可在 Changes 查看",added:0,removed:0,unknownStats:true});
      }
      if(message.role==="assistant" && message.turnId){
        message.createdThreads=children.get(message.turnId);
        const paths=Array.from(applied.get(message.turnId)?.values()??[]).map(function normalize(p){return p.replace(/\\/g,"/");});
        const replyText=[message.content,...(message.process??[]).flatMap(function answer(p){return p.assistantText?[p.label]:[];})].join("\n");
        const mentioned=paths.filter(function cited(p){return replyText.includes(p.split("/").at(-1)!);});
        message.markdownFiles=(await Promise.all(mentioned.map(function check(p){return existingMarkdown(workspaceRoot,p);}))).filter(function present(p):p is string{return !!p;});
      }
      if(message.role!=="assistant" || !message.turnId)continue;
      for(const step of message.process??[])if(step.prompt?.id)embedded.add(step.prompt.id);
      message.compactSequences=Array.from(compactions.get(message.turnId)??[]);
      const record=turnRecords.get(message.turnId);
      message.taskChain=message.taskChain??record?.todoChainId??message.turnId;
      message.terminal=completedAt.has(message.turnId) && !(live?.id===message.turnId && (live.running || live.interaction || live.stopping));
      if(live?.id===message.turnId && live.stopping){message.status="正在停止";message.terminal=false;}
      if(live?.id===message.turnId && live.pauseAfterRecord && !message.terminal){
        message.content="";message.process=message.process?.filter(function visible(step){return !step.assistantText || !/(?:已(?:经)?(?:暂停|停止)|(?:任务|工作)已结束)/u.test(step.label);});
      }
      message.taskComplete=message.terminal && message.status==="本轮已完成" && /(?:^|\n)整项任务已完成[。.!！]?\s*$/u.test(message.content) && (message.todo?.todos??[]).every(function done(t){return t.status==="completed";});
      message.startedAt=record?.startedAt;
      const start=record?.startedAt ?? Date.parse(states.get(message.turnId)?.turnStartedAt?.[message.turnId]??"");
      if(Number.isFinite(start))message.startedAt=start;
    }
    // 新旧消息都按启动提示和助手回合配对，只比较相邻冻结模型。
    const ordered=records.slice().sort(function chronological(a,b){return a.startedAt-b.startedAt;});
    const changes=new Map<string,string>();
    for(const [index,turn] of ordered.entries()){
      const before=ordered[index-1]?.frozenRunConfig?.modelRef,after=turn.frozenRunConfig?.modelRef;
      if(!before || !after || before.provider===after.provider && before.modelId===after.modelId)continue;
      const qualify=before.provider!==after.provider;
      changes.set(turn.id,"模型从 "+(qualify?before.provider+"/":"")+before.modelId+" 更换到 "+(qualify?after.provider+"/":"")+after.modelId);
    }
    let prompt:WorkLine|undefined;
    for(const m of [...messages,...(live && !live.saved?[live.line]:[])]){
      if(m.role==="user" && !prompt && !m.id?.startsWith("input:"))prompt=m;
      if(m.role!=="assistant" || !m.turnId)continue;
      if(prompt)prompt.modelChange=changes.get(m.turnId);
      prompt=undefined;
    }
    const usage=await runtime.turns.getContextUsage({sessionId:s.id}).catch(function unknown(){return null;});
    const inherited:WorkLine[]=[];
    if(s.forkSource){
      const snapshot=await readScopedForkSnapshot(runtimePorts,s.id) as WorkForkSnapshot|null;
      if(!snapshot)throw new Error("WORK_FORK_NOT_READY");
      const ends=new Set(snapshot.anchors.map(function endpoint(anchor){return anchor.historyEnd-1;}));
      for(const [index,message] of snapshot.history.entries()){
          const row={...message,forkTurnId:ends.has(index)?message.turnId:undefined};
          const historyLine=inheritedWorkLine(snapshot,row);
          inherited.push(historyLine);
          for(const step of historyLine.process??[])if(step.prompt?.id)embedded.add(step.prompt.id);
        }
    }
    const readOnlyReason=live?.running || live?.interaction ? undefined : await blocked(s,records,events,execution);
    // 只使用已经返回的资格结果；冻结展示和首次打开均不等待 checkpoint 扫描。
    const forkKey=JSON.stringify([s.id,Array.from(completedAt),records.map(t=>[t.id,t.status]),stored.length]);
    if(checkForks && completedAt.size && records.every(t=>t.frozenRunConfig?.workContextVersion===1 && t.frozenRunConfig.capabilityCeiling?.productMode==="work")){
      scheduleForkPoints(s.id,forkKey);
      if(forkCandidates?.key===forkKey)for(const row of messages){
        if(row.role==="assistant" && row.turnId && forkCandidates.ids.has(row.turnId))row.forkTurnId=row.turnId;
      }
    }
    return { usage,checkpointTurnId:records.reduce<typeof records[number] | undefined>(function newest(last,turn){return !last || turn.startedAt>last.startedAt?turn:last;},undefined)?.id,title: s.title ?? "新对话", pinnedSkills:s.presentation?.pinnedSkills?.map(function pin(k){return k.skillRef;}), messages:[...inherited,...messages].filter(function visible(m){return !m.id || !embedded.has(m.id);}), blocked:readOnlyReason, turn: live && !live.saved ? { id: live.id, running: live.running || !!live.stopping, line: live.line, interaction: live.running ? undefined : live.interaction, feedback: live.feedback } : undefined } satisfies WorkView;
}
/** 业务命令由同一 Workspace 私有通道串行接纳，观察与执行独立。 */
async function dispatch(c: WorkCommand | { op: "activity" | "ownedActivity" | "pause" | "shutdown" }) {
  if(c.op==="pause" || c.op==="shutdown")branches.cancel();
  if (c.op === "shutdown") {
    await ready.catch(function bootstrapFailed() { /* 启动失败时仍允许释放已经创建的 Runtime。 */ });
    for (const [id, live] of owned) if (live.running || live.interaction) await stop(id, live);
    if((await runner?.stop())?.unconfirmedTurnIds.length)throw new Error("WORK_STOP_PENDING");
    await runtime?.shutdown?.();
    return;
  }
  const root = await ready;
  if (c.op === "ownedActivity") {
    if(runner.listExecutions().length)return true;
    for (const [id, live] of owned) if (live.running || live.interaction || await runtime.jobs.hasActiveJobs(id)) return true;
    return false;
  }
  // 只允许已有受管进程在撤销信任后执行内部暂停收尾，不受理新的插件操作。
  if (c.op !== "pause" && (await trustPolicy.getTrustStatus(workspaceRoot)).status !== "trusted") throw new Error("WORK_TRUST_REQUIRED");
  if (c.op === "activity") {
    const a = await activity();
    return a.targets.length > 0 || a.jobsActive || a.foreign;
  }
  if (c.op === "pause") {
    // 与终端工作区注销一致，只停止本宿主拥有的任务，外部工作区状态不阻塞本地注销。
    for(const [sessionId,live] of owned){
      if(live.running || live.interaction)await stop(sessionId,live);
      const jobs=jobsOf(sessionId);
      let pageCursor:string|undefined;
      do{const page=await jobs.list({limit:50,pageCursor});
        for(const job of page.jobs)if(job.canStop && ["starting","running","stopping"].includes(job.status)){
          await jobs.stop({jobId:job.jobId,source:"host"});
          if(["starting","running","stopping"].includes((await jobs.read({jobId:job.jobId})).job.status))throw new Error("WORK_STOP_PENDING");
        }
        pageCursor=page.nextPageCursor;
      }while(pageCursor);
    }
    if((await runner.stop()).unconfirmedTurnIds.length)throw new Error("WORK_STOP_PENDING");
    await runtime.shutdown?.();
    return;
  }
  if (c.op === "create") {
    projectId ??= (await runtime.projects.create({ name: basename(workspaceRoot), workspaceRoot })).id;
    root.bindThreadsProject(projectId);
    const s = await runtime.sessions.create({ projectId, title: "新对话", productMode: "work", defaultRunConfig:await createNodeUserSettingsService().readSessionDefaults() });
    return { id: s.id, title: s.title };
  }
  if (c.op === "chats") return (await runtime.sessions.list()).filter(belongs).sort(function recent(a,b) { return b.updatedAt - a.updatedAt; }).map(function chat(s) { return { id: s.id, title: s.title ?? "新对话", blank: !s.forkSource && !s.activeTurnId && !s.presentation?.messages?.length && !owned.has(s.id) }; });
  if(c.op==="branch" || c.op==="cancelBranch")throw new Error("WORK_REQUEST_INVALID");
  if (!("sessionId" in c) || !c.sessionId) throw new Error("WORK_REQUEST_INVALID");
  const s = await runtime.sessions.get(c.sessionId);
  if (!s || !belongs(s)) throw new Error("WORK_OWNERSHIP_DENIED");
  if(c.op==="listFiles" || c.op==="readFile" || c.op==="resolveFile" || c.op==="revealFile"){
    try{
      if(c.op==="listFiles")return await listWorkFiles(workspaceRoot,c.path,c.offset);
      if(c.op==="resolveFile")return await resolveWorkFile(workspaceRoot,c.path);
      if(c.op==="revealFile")return await revealWorkFile(workspaceRoot,c.path);
      return await readWorkFile(workspaceRoot,c.path);
    }catch(e){
      if(e instanceof Error && /^WORK_FILE_[A-Z]+$/.test(e.message))throw e;
      const code=(e as NodeJS.ErrnoException).code;
      throw new Error(code==="ENOENT" || code==="ENOTDIR"?"WORK_FILE_MISSING":"WORK_FILE_UNAVAILABLE");
    }
  }
  if(c.op==="forkSession"){
    let result;
    try{result=await runtime.sessions.fork({sourceSessionId:s.id,atTurnId:c.turnId,requestId:c.requestId});}
    catch(e){const code=(e as {code?:string}).code;throw new Error(code==="TURN_NOT_FOUND"?"WORK_FORK_NOT_FOUND":code==="TURN_NOT_RESUMABLE"||code==="CANONICAL_MESSAGE_INVALID"?"WORK_FORK_NOT_READY":code==="WORK_HISTORY_READ_ONLY"?"WORK_SESSION_READ_ONLY":"WORK_FORK_FAILED");}
    changed(result.sessionId);return result;
  }
  if(c.op==="listAttachments"){
    let cursor:number|undefined;
    const assets:{id:string;name:string}[]=[];
    do{const page=await runtime.sessions.listAttachments({sessionId:s.id,cursor,limit:100});assets.push(...page.items.map(function display(a){return {id:a.id,name:a.name};}));cursor=page.nextCursor;}while(cursor!==undefined);
    return assets;
  }
  if(c.op==="selectBrowser")return;
  const live = owned.get(s.id);
  if(c.op==="resume"){
    const target={sessionId:s.id,turnId:c.turnId};
    const latest=await runtimePorts.turnStore.getLatest(s.id);
    if(!live || live.id!==c.turnId || latest?.id!==live.id || live.child || live.stopping || live.running || live.interaction)return "当前没有可由此宿主恢复的回合。";
    const fact=await runtime.turns.getRecoverableState(target);
    if(!fact?.recoverable || !["interrupted_recoverable","limit_reached"].includes(fact.status))return "回合状态不允许恢复。";
    live.controller=new AbortController();live.running=true;live.saved=false;live.feedback=undefined;
    live.message.stopSource=undefined;live.pauseAfterRecord=undefined;
    live.settled=execute(s.id,live,runtime.turns.continue({...target,signal:live.controller.signal}));
    changed(s.id);return "已请求继续原回合。";
  }
  if(c.op==="undoPreview" || c.op==="undoConfirm"){
    if(live?.running || live?.interaction || await blocked(s))throw new Error("WORK_SESSION_READ_ONLY");
    if(c.op==="undoConfirm"){
      const prior=undoPreviews.get(s.id);
      if(!prior || prior.turnId!==c.turnId || prior.token!==c.token)return "预览已失效，请重新预览本轮修改。";
      undoPreviews.delete(s.id);
      try{
        const result=await runtime.undo.execute({sessionId:s.id,confirmed:true,expectedTurnId:c.turnId,expectedRevision:prior.revision});
        changed(s.id);
        return result.status==="completed"?"已撤销本轮文件修改。":"撤销未完成，请核对文件状态。";
      }catch{return "撤销未完成。目标、文件状态或权限可能已变化，请重新预览。";}
    }
    undoPreviews.delete(s.id);
    const preview=await runtime.undo.preview({sessionId:s.id,expectedTurnId:c.turnId});
    if(preview.status!=="available" || preview.turnId!==c.turnId || !preview.revision){
      const records=(await runtimePorts.fileMutationStore.listBySession(s.id)).filter(function original(m){return m.turnId===c.turnId && m.operation!=="undo" && m.status==="applied";});
      const undone=records.length>0 && records.every(function reverted(m){return !!m.undoneBy;});
      const message=undone?"本轮文件修改已撤销。":preview.turnId && preview.turnId!==c.turnId?"此卡不是最近可撤销的修改回合。":preview.reason==="UNDO_CONFLICT"?"文件状态已变化，无法安全撤销。":preview.reason==="UNDO_NOT_FOUND"?"没有可撤销的修改，文件可能已经撤销。":"本轮修改当前无法安全撤销。";
      return {files:[],message};
    }
    const token=randomUUID();
    undoPreviews.set(s.id,{token,turnId:c.turnId,revision:preview.revision});
    return {files:[...new Set(preview.files.map(function path(f){return f.path;}))],token,message:"确认撤销本轮对以下文件的修改？"};
  }
  if(c.op==="cliReport"){
    const parsed=parseSlashAction(c.content);
    if(parsed.kind!=="action" || !["undo_preview","undo_confirm","list_permission_grants","revoke_permission_grant","show_context","show_job"].includes(parsed.action.type))throw new Error("WORK_REQUEST_INVALID");
    if(parsed.action.type!=="show_context" && parsed.action.type!=="show_job" && (live?.running || live?.interaction || await blocked(s)))throw new Error("WORK_SESSION_READ_ONLY");
    let controller=reports.get(s.id);
    if(!controller){
      const localRequire=createRequire(__filename);
      const load=new Function("specifier","return import(specifier)") as (url:string)=>Promise<typeof import("@autopilot-agent/cli/dist/controller.js")>;
      const {createCliController}=await load(pathToFileURL(localRequire.resolve("@autopilot-agent/cli/dist/controller.js")).href);
      controller=createCliController({runtime,workspaceRoot,sessionId:s.id,renderer:{format:"text",render:function render(){return "";}}});
      reports.set(s.id,controller);
    }
    const result=await controller.dispatch(parsed.action);
    return [...result.lines,result.message].filter(Boolean).join("\n");
  }
  if(c.op==="compact"){
    if(live?.running || live?.interaction || s.activeTurnId)return {changed:false,message:"回合仍在运行或等待交互，请等待结束或中断后再压缩。"};
    if(await blocked(s))throw new Error("WORK_SESSION_READ_ONLY");
    try {
      const result=await runtime.turns.compact({sessionId:s.id,turnId:c.turnId,trigger:"manual"});
      changed(s.id);
      return {changed:result.outcome==="changed",message:result.outcome==="changed" ? '已压缩：'+result.preTokens+' → '+result.postTokens+' token' : "已跳过：没有可压缩的历史。"};
    } catch(error) {
      if(error && typeof error==="object" && "code" in error && error.code==="INTERACTIVE_TOOL_CONFLICT")return {changed:false,message:"本轮仍有待恢复的工具调用，请先继续原回合，完成后再压缩。"};
      if(error instanceof Error && ["compact 摘要输入超过模型窗口，无法继续裁剪；原上下文已保留","compact 后上下文仍超过目标预算","compact 摘要为空或超过安全长度","compact 缺少当前 Turn 的摘要采样器","compact 摘要采样器不允许工具调用"].includes(error.message))return {changed:false,message:error.message};
      return {changed:false,message:"压缩失败 · "+safeError(error)};
    }
  }
  if(c.op==="questionAnswers"){
    return readAnswers(s.id,c.turnId,c.requestId);
  }
  if(c.op==="turnDiff")return savedPatch(s.id,c.turnId,await root.readSessionEvents(s.id));
  if(c.op==="deleteChat")return writeSession(async function removeHistory(){
    if(live?.running || live?.stopping || live?.interaction || await blocked(s))throw new Error("WORK_SESSION_READ_ONLY");
    const deleted=await runtime.sessions.delete(s.id);
    if(deleted){reports.delete(s.id);owned.delete(s.id);changed(s.id);}
    return deleted;
  });
  if(c.op==="effort" || c.op==="setPermission" || c.op==="setEffort" || c.op==="setModel" || c.op==="rename"){
    return writeSession(async function sessionSettings(){
      const current=await runtime.sessions.get(s.id);
      if(!current || !belongs(current))throw new Error("WORK_OWNERSHIP_DENIED");
      const reason=live?.running || live?.interaction ? undefined : await blocked(current);
      if(c.op!=="effort" && reason)throw new Error("WORK_SESSION_READ_ONLY");
      if(c.op==="rename"){await runtime.sessions.rename(s.id,c.title.trim());changed(s.id);return;}
      const defaults=root.getRuntimeStatusDefaults();
      const projectConfig=current.projectId ? (await runtime.projects.get(current.projectId))?.defaultRunConfig : undefined;
      const fallbackProfile=projectConfig?.reasoningProfile ?? defaults.reasoningProfile;
      let config=current.defaultRunConfig;
      if(c.op==="setPermission"){
        if(live?.running || live?.interaction || current.activeTurnId)throw new Error("WORK_SESSION_READ_ONLY");
        await createNodeUserSettingsService().saveSessionSelection({permissionMode:c.mode},async function applySession(){
          const latest=await runtime.sessions.get(s.id);
          if(!latest || !belongs(latest))throw new Error("WORK_OWNERSHIP_DENIED");
          return runtime.sessions.setDefaultRunConfig(s.id,{...latest.defaultRunConfig,permissionMode:c.mode});
        });
        config=(await runtime.sessions.get(s.id))?.defaultRunConfig;
      }
      const catalog=defaults.modelCapabilities ?? [];
      const models=catalog.filter(function configured(cap){
        return cap.provider===defaults.modelRef?.provider && cap.modelId===defaults.modelRef?.modelId ||
          configuredModels.includes(cap.provider+"/"+cap.modelId) || cap.provider==="firstParty" && configuredModels.includes(cap.modelId);
      }).map(function option(cap){
        // 与 Web 设置页一样按目标协议的能力目录列档；拒绝会令下一轮无法启动的组合。
        return {provider:cap.provider,modelId:cap.modelId,disabled:cap.supportsToolCalls===false ||
          (!cap.requestableEfforts.length && !!fallbackProfile?.effort)};
      });
      if(c.op==="setModel"){
        const model=models.find(function match(m){return m.provider===c.provider && m.modelId===c.modelId;});
        const cap=catalog.find(function match(m){return m.provider===c.provider && m.modelId===c.modelId;});
        if(!model || model.disabled || !cap)throw new Error("WORK_MODEL_UNAVAILABLE");
        const profile=config?.reasoningProfile ?? fallbackProfile;
        const next=profile?.effort && cap.requestableEfforts.includes(profile.effort) ? profile.effort :
          cap.defaultReasoningEffort ?? (cap.requestableEfforts.includes("medium") ? "medium" : cap.requestableEfforts[0]);
        await createNodeUserSettingsService().saveSessionSelection({modelRef:{provider:model.provider,modelId:model.modelId}},async function applySession(){
          const latest=await runtime.sessions.get(s.id);
          if(!latest || !belongs(latest))throw new Error("WORK_OWNERSHIP_DENIED");
          return runtime.sessions.setDefaultRunConfig(s.id,{...latest.defaultRunConfig,modelRef:{provider:model.provider,modelId:model.modelId},
          reasoningProfile:next ? {...profile,effort:next as ReasoningEffort} : undefined});
        });
        config=(await runtime.sessions.get(s.id))?.defaultRunConfig;
      }
      const ref=config?.modelRef ?? projectConfig?.modelRef ?? defaults.modelRef;
      const capability=catalog.find(function match(row){return row.provider===ref?.provider && row.modelId===ref?.modelId;});
      const options=capability?.requestableEfforts ?? [];
      if(c.op==="setEffort"){
        const effort=options.find(function allowed(value){return value===c.effort;});
        if(!effort)throw new Error("WORK_EFFORT_UNAVAILABLE");
        await createNodeUserSettingsService().saveSessionSelection({effort:effort as ReasoningEffort},async function applySession(){
          const latest=await runtime.sessions.get(s.id);
          if(!latest || !belongs(latest))throw new Error("WORK_OWNERSHIP_DENIED");
          return runtime.sessions.setDefaultRunConfig(s.id,{...latest.defaultRunConfig,reasoningProfile:{...(config?.reasoningProfile ?? fallbackProfile),effort:effort as ReasoningEffort}});
        });
        config=(await runtime.sessions.get(s.id))?.defaultRunConfig;
      }
      const executingId=(live?.running || live?.interaction)?live.id:current.activeTurnId;
      const frozen=executingId?await runtime.turns.getFrozenRunConfig({sessionId:s.id,turnId:executingId}):undefined;
      return {permissionMode:frozen?.executionPermissionMode ?? frozen?.permissionMode ?? config?.permissionMode ?? projectConfig?.permissionMode ?? "ask",model:ref?.modelId ?? "未配置模型",provider:ref?.provider,models,value:config?.reasoningProfile?.effort ?? fallbackProfile?.effort ?? capability?.defaultReasoningEffort,options,reason:reason ?? (options.length ? undefined : "当前模型没有可确认的思考档位")};
    });
  }
  if(c.op==="threadStatus"){
    const facade=root.createHumanThreads(), {group}=await facade.groupOf({protocolVersion:1,threadId:s.id});
    if(!group?.enabled)return [];
    return Promise.all(group.members.map(async function member(m){
      const info=await facade.read({protocolVersion:1,groupId:group.groupId,threadId:m.threadId,limit:8});
      const deliveries=await facade.messages({protocolVersion:1,groupId:group.groupId,threadId:m.threadId,limit:100});
      return {id:m.threadId,title:info.thread.title??m.title??m.threadId,status:info.turn?.status??"尚未开始",messages:deliveries.items.slice(-12).map(function msg(item){return {id:item.messageId,content:item.content,status:item.deliveryStatus,mode:item.mode};})};
    }));
  }
  if(c.op==="openLink"){await navigatePreview(previews.openManualLink(c.url).navigationUrl,s.id);return;}
  if(c.op==="preview")return openPreview(s.id,c.id);
  if(c.op==="image"){const image=await images.read({sessionId:s.id,id:c.id});return "data:"+image.image.mimeType+";base64,"+Buffer.from(image.bytes).toString("base64");}
  if(c.op==="skills"){try{return await root.listSkills();}catch(e){if(e instanceof Error && e.message==="CLI_SKILL_CAPABILITY_UNAVAILABLE")return [];throw e;}}
  if(c.op==="enableThreads"){const facade=root.createHumanThreads(); if(!(await facade.groupOf({protocolVersion:1,threadId:s.id})).group)await facade.enable({protocolVersion:1,rootThreadId:s.id,requestId:randomUUID()});runner.kick();return;}
  if(c.op==="jobOutput"){const result=await jobsOf(s.id).read({jobId:c.id,stdoutCursor:c.stdoutCursor,stderrCursor:c.stderrCursor});return {...result.output,status:result.job.status};}
  if(c.op==="jobs" || c.op==="stopJob"){const jobs=jobsOf(s.id);let cursor:string|undefined;const rows=[];do{const page=await jobs.list({limit:50,pageCursor:cursor});rows.push(...page.jobs);cursor=page.nextPageCursor;}while(cursor);
    if(c.op==="jobs")return rows.map(function job({jobId,status,canStop,startedAt,finishedAt}){return {jobId,status,canStop:canStop && status!=="stopping",startedAt,finishedAt};});
    if(!("id" in c))throw new Error("WORK_REQUEST_INVALID");
    if(!rows.some(function own(j){return j.jobId===c.id && j.canStop && j.status!=="stopping";}))throw new Error("WORK_OWNERSHIP_DENIED");await jobs.stop({jobId:c.id,source:"host"});return;}
  if(c.op==="inputs" || c.op==="cancelInput" || c.op==="resendInput"){
    const rows=await runtime.inbox.list({sessionId:s.id});
    const last=rows.at(-1), saved=s.presentation?.messages.at(-1) as Message|undefined;
    const latest=await runtimePorts.turnStore.getLatest(s.id);
    const editable=last && !live?.running && !live?.interaction && last.origin?.kind!=="thread" && (last.status==="pending" || last.status==="cancelled") && saved?.role==="assistant" && saved.stopSource==="manual" && saved.editableInputId===last.inputId && latest?.id===saved.turnId && latest?.status==="interrupted";
    const prompt=saved?.editablePromptId && saved.role==="assistant" && saved.stopSource==="manual" && latest?.id===saved.turnId && latest?.status==="interrupted" && !live?.running && !live?.interaction
      ? (s.presentation?.messages as Message[]).find(function own(m){return m.role==="user" && !m.origin && m.id===saved.editablePromptId;}) : undefined;
    if(c.op==="inputs"){
      const inputs:WorkResults["inputs"]=rows.map(function input(i){return {inputId:i.inputId,fileMentions:i.fileMentions,filePrompt:i.displayContent!==undefined,content:i.displayContent??i.content,delivery:i.delivery,status:i.status,editable:!!editable && i===last,sourceThread:i.origin?.kind==="thread"?i.origin.threadId:undefined,attachments:i.attachments.map(function ref({id,name}){return {id,name};}),skillMentions:mentionsIn(i.selectedSkills),skills:i.selectedSkills.map(function name(k){return k.skillRef;})};});
      if(prompt?.id)inputs.push({inputId:prompt.id,fileMentions:prompt.fileMentions,filePrompt:prompt.filePrompt,content:prompt.content,delivery:"direct",status:"interrupted",editable:true,attachments:prompt.attachments??[],skills:prompt.skillRefs??[]});
      return inputs;
    }
    if(c.op==="resendInput"){
      const requestId="resend:"+c.id;
      if(live?.prompt?.id===requestId && (live.running || live.saved) || s.presentation?.messages?.some(function sent(m){return m.id===requestId;}))return;
      if(prompt?.id===c.id && !live?.stopping && !await blocked(s)){
        if(root.getStartupConfigurationError())throw new Error("WORK_MODEL_SETTINGS_REQUIRED");
        const refs=await Promise.all((prompt.attachments??[]).map(async function ref(a){return (await images.read({sessionId:s.id,id:a.id})).image;}));
        const skills=await Promise.all((prompt.skillRefs??[]).map(function resolve(k){return root.resolveSkill(k);}));
        start(s.id,randomUUID(),requestId,c.content,refs,skills,false,undefined,prompt.skillMentions?.filter(function valid(m){return c.content.startsWith("/"+m.label,m.start);}),prompt.skillRefs);return;
      }
      if(live?.stopping || !editable || last.inputId!==c.id || await blocked(s))throw new Error("WORK_INPUT_EXPIRED");
      const refs=await Promise.all(last.attachments.map(async function image(a){return (await images.read({sessionId:s.id,id:a.id})).image;}));
      if(root.getStartupConfigurationError())throw new Error("WORK_MODEL_SETTINGS_REQUIRED");
      if(last.status==="pending" && !await runtime.inbox.cancel(c.id))throw new Error("WORK_INPUT_EXPIRED");
      const mentions=mentionsIn(last.selectedSkills).filter(function valid(m){return c.content.startsWith("/"+m.label,m.start);});
      start(s.id,randomUUID(),requestId,c.content,refs,last.selectedSkills.flatMap(function skill(k){return k.skillId && k.contentHash?[{skillId:k.skillId,contentHash:k.contentHash}]:[];}),false,undefined,mentions,last.selectedSkills.map(function ref(k){return k.skillRef;}));return;
    }
    if(c.op!=="cancelInput")throw new Error("WORK_REQUEST_INVALID");
    if(!rows.some(function own(i){return i.inputId===c.id && i.status==="pending" && i.origin?.kind!=="thread";}) || !await runtime.inbox.cancel(c.id))throw new Error("WORK_INPUT_EXPIRED");return;
  }
  if(c.op==="open")return readWorkView(s,live,true);
  if (c.op === "send" || c.op === "deliver") {
    const messages = (s.presentation ??= { messages: [] }).messages;
    if (live?.prompt?.id === c.requestId || messages.some(function duplicate(m) { return m.id === c.requestId || m.id==="input:"+c.requestId; })) {
      if(live?.stopping && c.op==="deliver" && live.id===c.turnId)await stop(s.id,live,"prompt");
      return preparedFiles.get(s.id)?.id===c.requestId?preparedFiles.get(s.id)?.value.notices:undefined;
    }
    const prior=(await runtime.inbox.list({sessionId:s.id})).find(function replay(input){return input.clientMessageId===c.requestId;});
    if(prior)return preparedFiles.get(s.id)?.id===c.requestId?preparedFiles.get(s.id)?.value.notices:undefined;
    if(c.op==="deliver" && (!live || live.id!==c.turnId || !(live.running || live.interaction?.kind==="approval")))throw new Error("WORK_INPUT_EXPIRED");
    if (c.op==="send" && (live?.running || live?.stopping || live?.interaction || await blocked(s))) throw new Error("WORK_SESSION_READ_ONLY");
    if (root.getStartupConfigurationError()) throw new Error("WORK_MODEL_SETTINGS_REQUIRED");
    const ref=s.defaultRunConfig?.modelRef;
    if(c.op==="send" && s.forkSource && ref && !root.getRuntimeStatusDefaults().modelCapabilities?.some(function available(m){return m.provider===ref.provider && m.modelId===ref.modelId;}))throw new Error("WORK_MODEL_UNAVAILABLE");
    root.ensureProjectAutopilotDirectory(workspaceRoot);
    if((c.attachmentIds?.length??0)+(c.images?.length??0)>10)throw new Error("WORK_IMAGE_LIMIT");
    const refs:SessionImageRef[]=[];
    for(const id of c.attachmentIds??[])refs.push((await images.read({sessionId:s.id,id})).image);
    for(const i of c.images??[])refs.push(await images.put({sessionId:s.id,name:i.name,mimeType:i.mimeType,bytes:Buffer.from(i.data,"base64")}));
    const savedPins=s.presentation?.pinnedSkills??[];
    const pins=c.pinned??savedPins.map(function name(k){return k.skillRef;});
    const content=c.fileMentions?.length?c.content:c.content.trim() || "请查看图片";
    const leading=c.fileMentions?.length?0:c.content.length-c.content.trimStart().length;
    const mentions=c.skillMentions??[];
    const catalog=mentions.length?await root.listSkills():[];
    let previousEnd=0;
    for(const mention of mentions){
      if(mention.start<previousEnd || !catalog.some(function match(skill){return skill.qualifiedName===mention.skillRef && skill.displayName===mention.label;}) || ![...(c.skills??[]),...pins].includes(mention.skillRef) || !c.content.startsWith("/"+mention.label,mention.start))throw new Error("WORK_REQUEST_INVALID");
      previousEnd=mention.start+1+mention.label.length;
    }
    if(new Set(mentions.map(function ref(m){return m.skillRef;})).size!==mentions.length)throw new Error("WORK_REQUEST_INVALID");
    const selectedSkills=await Promise.all([...new Set([...(c.skills??[]),...pins])].map(async function resolve(skillRef){
      const skill=await root.resolveSkill(skillRef);
      const m=mentions.find(function selected(m){return m.skillRef===skillRef;});
      return {skillRef,...skill,pinned:pins.includes(skillRef),...(m?{mention:{start:m.start-leading,label:m.label}}:{})};
    }));
    let prepared=preparedFiles.get(s.id);
    if(c.fileMentions?.length && prepared?.id!==c.requestId){
      let end=0;
      for(const m of c.fileMentions){if(m.start<end || !c.content.startsWith("@"+m.path,m.start))throw new Error("WORK_REQUEST_INVALID");end=m.start+m.path.length+1;}
      prepared={id:c.requestId,value:await prepareWorkFiles(workspaceRoot,content,c.fileMentions)};
      preparedFiles.set(s.id,prepared);
    }
    const frozen=prepared?.id===c.requestId?prepared.value:undefined;
    const modelContent=frozen?.content??content;
    const display=frozen?{displayContent:content,fileMentions:c.fileMentions}:{};
    const nextPins=c.pinned ? selectedSkills.filter(function pinned(k){return k.pinned;}).map(function pin(k){return {skillRef:k.skillRef,skillId:k.skillId,contentHash:k.contentHash,pinnedAt:Date.now()};}) : undefined;
    if(c.op==="deliver" && live && c.delivery==="steer" && !refs.length){
      const plain=/^(?:请|请你)?(?:现在|立即|先)?(?:暂停|停止|结束)(?:一下)?(?:当前)?(?:任务|执行|工作)?[。！!.\s]*$/u.test(content);
      if(plain){
        const seq=live.presentation.lastSeqByTurn[live.id]??0;
        live.stopping=true;live.feedback="正在停止";live.controller.abort();changed(s.id);
        await writeSession(async function remember(){const current=await runtime.sessions.get(s.id);if(!current)throw new Error("WORK_SESSION_READ_ONLY");const entries=(current.presentation??={messages:[]}).messages;const id="input:"+c.requestId;if(!entries.some(function same(m){return m.id===id;})){const prompt:Message={id,role:"user",content,stopPrompt:true,inputAnchor:{turnId:live.id,seq},createdAt:Date.now()};entries.push(prompt);}await runtime.sessions.save(current);});
        await stop(s.id,live,"prompt");return;
      }
      if(/^(?:请|先)?(?:暂停|停止|结束).*(?:记录|小本本|台账)/u.test(content))live.pauseAfterRecord={requestId:c.requestId,content};
    }
    if(c.op==="deliver" && c.delivery==="queue"){await runtime.inbox.post({sessionId:s.id,clientMessageId:c.requestId,delivery:"queue",content:modelContent,...display,attachments:refs,selectedSkills});changed(s.id);return frozen?.notices;}
    if(c.op==="deliver"){const seq=live!.presentation.lastSeqByTurn[c.turnId]??0;const input=await runtime.turns.steer({sessionId:s.id,turnId:c.turnId,content:modelContent,...display,clientMessageId:c.requestId,attachments:refs,selectedSkills,delivery:c.delivery});(live!.anchors??=new Map()).set(input.inputId,seq);changed(s.id);return frozen?.notices;}
    // 手动「继续执行」不改变 Core 的新回合语义，只关联明确接续的上一条展示链。
    const previous=messages.at(-1) as Message|undefined;
    let taskContinuationOf:string|undefined;
    if(previous?.role==="assistant" && previous.turnId && !/整项任务已完成[。.!！]?\s*$/u.test(previous.content) && /^(?:那)?(?:为什么不继续|请继续|继续)/u.test(content)){
      const record=await runtimePorts.turnStore.getLatest(s.id);
      if(record?.id===previous.turnId){
        const chain=record.todoChainId??record.id;
        const events=await root.readSessionEvents(s.id);
        const todo=events.map(function fact(e){return e.event;}).reverse().find(function same(e){return e.type==="todo_updated" && (e.todoChainId??e.turnId)===chain;});
        if(todo?.type==="todo_updated" && todo.todos.some(function unfinished(t){return t.status!=="completed";}) && continuesWork(content,previous.content+" "+todo.todos.map(function name(t){return t.content;}).join(" ")))taskContinuationOf=previous.taskContinuationOf??chain;
      }
    }
    start(s.id,randomUUID(),c.requestId,content,refs,selectedSkills.map(function active({skillId,contentHash}){return {skillId,contentHash};}),false,nextPins,mentionsIn(selectedSkills),selectedSkills.map(function ref(k){return k.skillRef;}),taskContinuationOf,taskContinuationOf?previous?.turnId:undefined,modelContent,!!frozen,c.fileMentions);return frozen?.notices;
  }
  if (!("turnId" in c) || !live || live.id !== c.turnId) throw new Error("WORK_OWNERSHIP_DENIED");
  if (c.op === "stop") { await stop(s.id, live,c.question?undefined:"manual"); return true; }
  if (live.running || !live.interaction || live.interaction.id !== c.interactionId) throw new Error("WORK_INTERACTION_EXPIRED");
  const target = { sessionId: s.id, turnId: live.id };
  const submitted = live.interaction;
  const fact = await runtime.turns.getExecutionState(target);
  const latest = await runtimePorts.turnStore.getLatest(s.id);
  const a = fact?.interaction?.approval?.event;
  const key = a?.type === "approval_required" ? a.result.approval.approvalId : fact?.interaction?.requestId;
  if(c.op==="retry" && submitted.kind==="expired" && submitted.reissue && latest?.id===live.id && fact?.execution==="inactive" && key===submitted.id && fact.interaction?.state==="expired"){
    live.controller=new AbortController();live.running=true;live.interaction=undefined;live.feedback=undefined;
    live.settled=execute(s.id,live,runtime.turns.continue({...target,signal:live.controller.signal}));changed(s.id);return;
  }
  if (latest?.id !== live.id || fact?.execution !== "inactive" || key !== c.interactionId || fact.interaction?.state!==(c.op==="retry"?"decided":"pending")) throw new Error("WORK_INTERACTION_EXPIRED");
  let next: Parameters<AgentRuntime["turns"]["continue"]>[0] = target;
  if (c.op === "answer" && live.interaction.kind === "question") {
    await runtime.questions.submit({ ...target, requestId: c.interactionId, answers: c.answers });
    next.requestId = c.interactionId;
  } else if (c.op === "approve" && live.interaction.kind === "approval" && live.interaction.decisions.includes(c.decision)) {
    await runtime.approvals.submit({ ...target, approvalId: c.interactionId, decision: c.decision });
    next.approval = { approvalId: c.interactionId, decision: c.decision === "deny" ? "deny" : "allow" };
  } else if (c.op === "retry" && submitted.kind === "retry" && live.continuation && fact.interaction?.state === "decided") {
    next = live.continuation;
  } else throw new Error("WORK_INTERACTION_EXPIRED");
  if(live.child){
    // 审批已保存，后续只允许重试原决定的恢复请求。
    live.continuation=next;live.interaction={kind:"retry",id:c.interactionId};changed(s.id);
    const control=await runtime.turns.requestInteractionContinuation?.({...target,approvalId:next.approval?.approvalId,requestId:next.requestId});
    if(!control?.queued)throw new Error("WORK_RESULT_UNCONFIRMED");
    live.interaction=undefined;live.running=true;runner.kick();changed(s.id);return;
  }
  live.continuation = next; live.feedback = undefined;
  live.interaction = undefined; live.running = true; live.controller = new AbortController();
  live.settled = execute(s.id, live, runtime.turns.continue({ ...next, signal: live.controller.signal }), submitted);
  changed(s.id);
}

/** 只把稳定错误码送回 UI，不传宿主路径、模型凭据或异常堆栈。 */
function safeError(e: unknown) {
  const value = e as { code?: string; message?: string };
  const code = value?.code || value?.message || "";
  return /^[A-Z][A-Z_0-9]{2,80}$/.test(code) ? code : "WORK_EXECUTION_FAILED";
}

const branches=createBranchReader();
const ready = initialize();
void ready.catch(function startupFailure() { /* 由初次命令返回启动错误。 */ });
const pendingBranch=new Map<string,AbortController>();
/** 关闭时包括正在等待信任核验的扫描。 */
function cancelScans(){for(const c of pendingBranch.values())c.abort();branches.cancel();}
let queue = Promise.resolve();
process.on("message", function receive(data: { id: string; command: Parameters<typeof dispatch>[0] }) {
  const c=data.command;
  if(c?.op==="cancelBranch"){branches.cancel(c.requestId);pendingBranch.get(c.requestId)?.abort();reply({id:data.id});return;}
  if(c?.op==="branch"){
    const id=c.requestId??data.id,controller=new AbortController();pendingBranch.set(id,controller);
    void (async function scan(){
      try{
        await ready;
        if((await trustPolicy.getTrustStatus(workspaceRoot)).status!=="trusted")throw new Error("WORK_TRUST_REQUIRED");
        controller.signal.throwIfAborted();
        const value=await branches.read(workspaceRoot,stateRoot,c.fileKey,c.comparison,id);
        controller.signal.throwIfAborted();reply({id:data.id,value});
      }catch(e){reply({id:data.id,error:safeError(e)});}
      finally{pendingBranch.delete(id);}
    })();return;
  }
  if(c?.op==="pause" || c?.op==="shutdown")cancelScans();
  queue = queue.then(async function handle() {
    if (!data.command) return;
    try { reply({ id: data.id, value: await dispatch(data.command) }); }
    catch (error) { reply({ id: data.id, error: safeError(error) }); }
  });
});

// 父进程异常消失也中断本进程执行，释放自有 Job 与沙箱。
process.once("disconnect", function disconnected() {
  cancelScans();
  for (const live of owned.values()) live.controller.abort();
  void queue.then(function cleanup() { return dispatch({ op: "shutdown" }); }).finally(function exit() { process.exit(); });
});



