/** 两个普通 Work 宿主共用公开事件、消息行与消费位置的展示投影。 */
import {sanitizeEventForExternal, type AgentRuntime, type Session} from "@autopilot-agent/core";
import {capturePresentationInputPosition, reducePresentationInput, selectTurnTimeline, selectTurnTodoSnapshot, selectToolCalls, selectToolProgress, type AgentPresentationState, type ToolCallItem} from "@autopilot-agent/presentation";
import {groupWebObservations, sameWorkToolFailure} from "../../../web/app/chat/web-observation-groups";
import {selectDiffSections} from "./work-turn-diff";
import type {WorkLine, WorkSkillMention} from "../shared/work/work-history-types";

export type InputRow = Awaited<ReturnType<AgentRuntime["inbox"]["list"]>>[number];
export type Message = NonNullable<Session["presentation"]>["messages"][number] & {fileMentions?:WorkLine["fileMentions"];filePrompt?:boolean;taskContinuationOf?:string;stopSource?:"manual"|"prompt"; editableInputId?:string;editablePromptId?:string;stopPrompt?:true;inputAnchor?:{turnId:string;seq:number};skillMentions?:WorkSkillMention[];skillRefs?:string[]};
/** 历史缺读失败与实时失败复用 Core 的受限展示投影；重试次数仅来自本次工具结果。 */
export function projectToolEnvelope(envelope:import("@autopilot-agent/core").AgentEventEnvelope){
  if(envelope.event.type!=="tool_result")return envelope;
  if(!envelope.event.retryCount && !(envelope.event.toolName==="edit_file" && envelope.event.result.status==="error" && envelope.event.result.error.code==="FILE_NOT_READ"))return envelope;
  const event=sanitizeEventForExternal(envelope.event);
  if(event.type!=="tool_result")return envelope;
  if(event.retryCount>0){
    const display=event.result.display;
    return {...envelope,event:{...event,result:{...event.result,display:{...display,titleKey:display?.titleKey??event.toolName,summary:[display?.summary,"重试 "+event.retryCount+" 次"].filter(Boolean).join(" · ")}}}};
  }
  return {...envelope,event};
}
/** 取回 Inbox 为每个已解析 Skill 冻结的正文位置。 */
export function mentionsIn(skills:readonly {skillRef:string;mention?:{start:number;label:string}}[]):WorkSkillMention[]{
  return skills.flatMap(function position(skill){return skill.mention?[{skillRef:skill.skillRef,...skill.mention}]:[];}).sort(function byOffset(a,b){return a.start-b.start;});
}
/** 读取这条消息随正文持久化的展示快照。 */
export function line(m: Message): WorkLine {
  const steps = (m.turnSegments ?? []).flatMap(function segment(s) { return [s.content, ...s.processSteps.map(function step(x) { return x.message; })]; });
  steps.push(...(m.processSteps ?? []).map(function step(x) { return x.message; }));
  const process:WorkLine["process"]=m.turnSegments?.flatMap(function segment(s){
    return [...(s.content?[{assistantText:true,label:s.content}]:[]),...s.processSteps.map(function step(x){return {label:x.message};})];
  });
  if(process?.length)process.push(...(m.processSteps??[]).map(function step(x){return {label:x.message};}));
  const failure = (m as Message & { failure?: { message?: string } }).failure;
  return { id:m.id,fileMentions:m.fileMentions,filePrompt:m.filePrompt, process, taskChain:m.taskContinuationOf,stopSource:m.stopSource,skillRefs:m.skillRefs,skillMentions:m.skillMentions,role: m.role, sourceThread:m.origin?.threadId, turnId:m.turnId, images:m.attachments?.map(function image({id,name}){return {id,name};}), content: m.content || failure?.message || "", steps };
}

/** 将 Core 允许展示的工具明细整理成可读文本。 */
function toolDetail(detail:ToolCallItem["detail"]):string|undefined {
  if(!detail)return;
  switch(detail.kind){
    case "read_file": return detail.path+" · 第 "+detail.startLine+"–"+(detail.endLine??"—")+" 行，共 "+detail.totalLines+" 行";
    case "glob_files": case "grep_paths": return detail.paths.join("\n");
    case "grep_content": return detail.files.map(function file(f){return f.path+" · "+f.lineNumbers.join(", ");}).join("\n");
    case "grep_counts": return detail.files.map(function file(f){return f.path+" · "+f.count;}).join("\n");
    case "web_fetch": return detail.host+" · "+detail.contentType+(detail.truncated?" · 已截断":"");
    case "web_search": return detail.sourceCount+" 个来源"+(detail.truncated?" · 已截断":"");
    case "open_preview": return detail.hostLabel+" · "+detail.copyUrl+(detail.jobId?"\nJob "+detail.jobId:"");
  }
}
/** 只消费共享 Presentation 的已脱敏工具事实；保留 Web 时间线中过程正文和工具的顺序。 */
export function locateInput(state:AgentPresentationState,id:string,input:InputRow,order:number){
  return reducePresentationInput(state,{kind:"host_event",event:{kind:"input",input:{inputId:input.inputId,turnId:id,delivery:input.delivery,content:input.displayContent??input.content,state:"consumed",position:capturePresentationInputPosition(state,id,order)}}});
}
/** 保留定位后的原文、附件和来源，旧版无消费事件时仍使用历史气泡。 */
export function timeline(state: AgentPresentationState, id: string, output: WorkLine, inputs?:Map<string,InputRow>): WorkLine {
  output.turnId = id;
  output.todo=selectTurnTodoSnapshot(state,id);
  const process: NonNullable<WorkLine["process"]> = [];
  let adjacentFailure=false;
  /** 将公开动作、对象和结果绑定到同一个真实工具实例。 */
  function tool(item: ToolCallItem,groupId?:string) {
    const detail=toolDetail(item.detail);
    const {id,kind,turnId,callId,toolName,profileKey,category,state:toolState,titleKey,target,resultSummary,errorCode,diff}=item;
    const previous=process.at(-1);
    if(adjacentFailure && previous?.tool && sameWorkToolFailure(previous.tool,item)){
      groupId=previous.groupId??("failed:"+previous.tool.callId);
      previous.groupId=groupId;
    }
    adjacentFailure=item.state==="failed";
    process.push({groupId,active:state.activeOperation?.id===item.id,tool:{id,kind,turnId,stepId:item.stepId,callId,toolName,profileKey,category,state:toolState,titleKey,target,resultSummary,errorCode,diff}, label: [selectToolProgress(state,item)?.action || item.toolName,item.target].filter(Boolean).join(" · "), previewId:item.detail?.kind==="open_preview"?item.detail.previewId:undefined, detail: [item.target??(item.state==="failed"?item.callId:undefined), item.errorCode==="FILE_NOT_READ"?undefined:item.resultSummary, detail, item.errorCode].filter(Boolean).join("\n") });
  }
  const calls = selectToolCalls(state,id);
  const byId = new Map(calls.map(function entry(call){ return [call.callId,call]; }));
  let answerPrefix="",finalText:string|undefined;
  for (const item of groupWebObservations(selectTurnTimeline(state,id),calls,true)) {
    if(item.kind!=="tool_call")adjacentFailure=false;
    if(item.kind==="input_notice" && item.position && inputs){
      const input=inputs.get(item.inputId);
      if(input?.turnId===id)process.push({label:input.displayContent??input.content,prompt:{id:"input:"+input.inputId,role:"user",fileMentions:input.fileMentions,filePrompt:input.displayContent!==undefined,content:input.displayContent??input.content,sourceThread:input.origin?.kind==="thread"?input.origin.threadId:undefined,images:input.attachments.map(function image({id,name}){return {id,name};}),skillMentions:mentionsIn(input.selectedSkills),skillRefs:input.selectedSkills.map(function ref(k){return k.skillRef;})}});
    }
    if(item.kind==="assistant_answer" && item.channel!=="process" && item.id.includes(":before:")){answerPrefix+=item.content;process.push({assistantText:true,label:item.content});}
    if(item.kind==="assistant_answer" && item.channel==="final" && !item.id.includes(":before:"))finalText=item.content;
    if (item.kind === "assistant_answer" && item.channel === "process") process.push({ assistantText:true,label: item.content });
    if (item.kind === "thinking" && item.summary) process.push({ active:state.activeOperation?.id===item.id,label: item.summary });
    if (item.kind === "tool_call") tool(item);
    if (item.kind === "web_tool_activity") for(const step of item.steps??[]){
      if(step.kind==="thinking")process.push({groupId:item.id,active:state.activeOperation?.id===step.id,label:step.summary});
      else tool(step,item.id);
    }
    if (item.kind === "tool_group") for (const callId of item.toolCallIds) {
      const child = byId.get(callId);
      if (child) tool(child);
    }
    if (item.kind === "approval") process.push({approval:true,label: item.toolName + (item.state==="required" ? " · 等待审批" : " · 已处理审批")});
    if (item.kind === "user_question") process.push({answerRequest:item.state==="answered"?{id:item.requestId,labels:item.answerSummary?.selectedLabels??[]}:undefined,label: item.questions.map(function title(q){return q.question;}).join(" · ") + " · " + ({required:"等待回答",answered:"已回答",cancelled:"已取消"}[item.state])});
    if (item.kind === "turn_summary") {
      output.durationMs=item.durationMs;
      output.status = {completed:"本轮已完成",failed:"本轮失败",interrupted:"本轮已停止",limit_reached:"已达到本轮执行上限",awaiting_approval:"等待审批",paused:"本轮已暂停"}[item.state];
    }
  }
  if(output.status==="本轮已完成" && finalText && (!output.content || output.content.endsWith(finalText)))output.content=finalText;
  else if(answerPrefix && output.content.startsWith(answerPrefix))output.content=output.content.slice(answerPrefix.length);
  output.diff = selectDiffSections(state.items,"turn",id)[0]?.files ?? [];
  if (process.length) output.process = process;
  return output;
}

