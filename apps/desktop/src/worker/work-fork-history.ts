/** 普通 Work 分叉的只读展示记录，写入时重绑到子消息和子附件。 */
import type {WorkLine} from "../shared/work/work-history-types";
import {createPresentationState,reducePresentationInput,selectToolCalls} from "@autopilot-agent/presentation";
import type {RuntimePorts,AgentEventEnvelope} from "@autopilot-agent/core";
import {readTurnPatch} from "./work-turn-patch";
import {line,timeline,locateInput,projectToolEnvelope,type Message} from "./work-history-projection";
export type FrozenReply=Pick<WorkLine,"frozenPatch"|"content"|"process"|"diff"|"status"|"terminal"|"durationMs"|"startedAt"|"stopSource"|"markdownFiles"|"compactSequences"> & {durationBasis?:"execution"};
export type WorkForkSnapshot=import("@autopilot-agent/core").ForkSnapshot & {desktopHistory?:Record<string,FrozenReply>;webEdits?:Record<string,NonNullable<WorkLine["frozenPatch"]>>};

type ForkRow=WorkForkSnapshot["history"][number];
/** 从已校验快照恢复，旧版本仅使用公开行与当时冻结的补丁。 */
export function inheritedWorkLine(snapshot:WorkForkSnapshot,row:ForkRow & {forkTurnId?:string}):WorkLine{
  const mapped=line(row),frozen=snapshot.desktopHistory?.[row.id];
  const process:WorkLine["process"]=frozen?.process ?? (mapped.process?.length?mapped.process:mapped.steps?.map(function step(label){return {label};}));
  const patch=frozen?.frozenPatch??snapshot.webEdits?.[row.id];
  const diff=patch?.length?patch:frozen?.diff ?? row.editDiffs?.map(function file(d){return {filePath:d.filePath,diffText:d.diff,added:0,removed:0,unknownStats:true};});
  return {...mapped,...frozen,durationMs:frozen?.durationBasis==="execution"?frozen.durationMs:undefined,process,diff,frozenPatch:patch,inherited:true,forkTurnId:row.forkTurnId,terminal:frozen?.terminal??(row.forkTurnId?true:undefined),status:frozen?.status??(row.forkTurnId?"本轮已完成":undefined)};
}
/** 只冻结静态展示字段，不保留预览、审批、查询或撤销操作。 */
async function freezeWorkReply(m:WorkLine,child:ForkRow,bound:Map<string,ForkRow>,assets:WorkForkSnapshot["assets"],frozenPatch:WorkLine["frozenPatch"],answers:(id:string)=>Promise<string[]>):Promise<FrozenReply>{
    const process:WorkLine["process"]=[];
    for(const [index,step] of (m.process??[]).entries()){
      const prompt=step.prompt,copy=prompt?.id?bound.get(prompt.id):undefined;
      let answerRequest=step.answerRequest;
      if(answerRequest && !m.inherited){
        const labels=await answers(answerRequest.id);
        if(labels.length)answerRequest={id:answerRequest.id,labels};
      }
      process.push({label:step.label,detail:step.detail,assistantText:step.assistantText,groupId:step.groupId,
        tool:step.tool?{...step.tool,turnId:child.turnId!}:undefined,answerRequest,
        prompt:prompt?{...prompt,inherited:true,id:copy?.id??child.id+":input:"+index,images:(copy?.attachments??assets.filter(function belongs(a){return prompt.images?.some(function same(image){return image.id===a.id;});})).map(function image({id,name}){return {id,name};}),content:copy?.content??prompt.content,turnId:undefined}:undefined});
    }
    const diff=frozenPatch?.length?frozenPatch.map(function summary({filePath,added,removed,unknownStats}){
      return {filePath,added,removed,unknownStats,diffText:"已冻结本轮文件补丁"};
    }):m.diff?.map(function freeze({fileKey,...file}){return file;});
    return {frozenPatch,content:m.content,process:process.length?process:undefined,diff,status:m.status,
      terminal:m.terminal,durationMs:m.durationMs,durationBasis:m.durationMs===undefined?undefined:"execution",startedAt:m.startedAt,stopSource:m.stopSource,markdownFiles:m.markdownFiles,compactSequences:m.compactSequences};
}

/** 两个宿主在 Core 冻结的前缀上逐轮投影；Desktop 可补当前原位展示和已有的补丁读取。 */
export async function freezeWorkHistory(ports:RuntimePorts,snapshot:WorkForkSnapshot,sourceRows:readonly ForkRow[],
  native?:{lines:WorkLine[];patch:(session:string,turn:string,events:AgentEventEnvelope[])=>Promise<NonNullable<WorkLine["frozenPatch"]>>}){
  const prior = await ports.sessionForkStore?.read(snapshot.sourceSessionId) as WorkForkSnapshot | null;
  const sessionId = snapshot.sourceSessionId;
  const [events, turns, inputs, session, mutations] = await Promise.all([
    ports.transcriptStore.getEvents(sessionId), ports.turnStore.list(sessionId), ports.inputInbox.list({sessionId}),
    ports.sessionStore.get(sessionId), ports.fileMutationStore.listBySession(sessionId),
  ]);
  const byTurn = new Map<string, AgentEventEnvelope[]>();
  for (const event of events) {
    const group = byTurn.get(event.turnId) ?? [];
    group.push(event);
    byTurn.set(event.turnId,group);
  }
  const inbox = new Map(inputs.map(function pair(i){return [i.inputId,i];}));
  const records = new Map(turns.map(function pair(t){return [t.id,t];}));
  const saved = session?.presentation?.messages ?? [];
  const touched = new Set(mutations.map(function turn(m){return m.turnId;}));
  const bound = new Map(sourceRows.map(function bind(row,i){return [row.id,snapshot.history[i]];}));
  const inherited = new Set(prior?.history.map(function key(row){return row.id;}));
  const ends = new Set(prior?.anchors.map(function point(a){return prior.history[a.historyEnd-1]?.id;}));
  const webEdits: NonNullable<WorkForkSnapshot["webEdits"]> = {};
  const history: NonNullable<WorkForkSnapshot["desktopHistory"]> = {};
  const visible=new Map(native?.lines.filter(function owned(m){return m.role==="assistant" && !m.inherited && m.turnId;}).map(function pair(m){return [m.turnId,m];}));
  for (const [index,row] of sourceRows.entries()) {
    if (row.role !== "assistant" || !row.turnId) continue;
    const id=row.turnId, child=snapshot.history[index];
    const m=prior && inherited.has(row.id) ? inheritedWorkLine(prior,{...row,forkTurnId:ends.has(row.id)?id:undefined}) : line(row);
    let files=m.frozenPatch;
    if (!m.inherited) {
      let state=createPresentationState();
      let end:AgentEventEnvelope|undefined;
      for(const e of byTurn.get(id)??[]){
        state=reducePresentationInput(state,{kind:"runtime_event",envelope:projectToolEnvelope(e)});
        if(e.event.type==="turn_started")end=undefined;
        if(["turn_completed","turn_failed","turn_limit_reached","turn_interrupted"].includes(e.event.type))end=e;
        if(e.event.type==="input_consumed"){
          const input=inbox.get(e.event.inputId);
          if(input?.turnId===id && input.delivery==="steer")state=locateInput(state,id,input,e.seq);
        }
        if(e.event.type==="context_usage_updated" && e.event.manualCompacted)(m.compactSequences??=[]).push(e.seq);
      }
      timeline(state,id,m,inbox);
      const original=visible.get(id);
      if(original){
        if(original.content)m.content=original.content;
        if(original.process?.length)m.process=original.process;
        if(original.diff?.length)m.diff=original.diff;
        m.markdownFiles=original.markdownFiles;
        m.stopSource=original.stopSource;
      }
      const record=records.get(id);
      m.terminal=!!end;
      m.startedAt=record?.startedAt;
      if(end?.event.type==="turn_interrupted"){
        const reply=saved.slice().reverse().find(function own(msg){return msg.turnId===id && msg.role==="assistant";}) as Message|undefined;
        m.stopSource??=reply?.stopSource??(saved.some(function marker(msg){return "clientRecordId" in msg && msg.clientRecordId==="manual-stop:"+id+":"+end.seq;})?"manual":undefined);
      }
      if(native && m.diff?.length)files=await native.patch(sessionId,id,byTurn.get(id)??[]);
      else if(touched.has(id) || m.diff?.length)files=await readTurnPatch(ports.fileMutationStore,sessionId,id,selectToolCalls(state,id),true);
    }
    if(!native && files?.length)webEdits[child.id]=files;
    history[child.id]=await freezeWorkReply(m,child,bound,snapshot.assets,files,async function answers(requestId){
      const record=await ports.userQuestionStore.getRequest({sessionId,turnId:id,requestId});
      return (record?.answer?.answers??[]).map(function text(a){return [...a.selected,...(a.custom?[a.custom]:[])].join("；");});
    });
  }
  snapshot.desktopHistory=history;
  if (Object.keys(webEdits).length) snapshot.webEdits = webEdits;
}
