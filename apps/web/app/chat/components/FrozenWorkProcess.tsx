/** 在子会话中展示冻结的终态、过程及回答，所有展开只访问这份快照。 */
import { Terminal } from "lucide-react";
import {useState,type ReactNode} from "react";
import type {Message} from "../chat-page-types";
import type {WorkProcessItem} from "../../../../desktop/src/shared/work/work-history-types";
import {workFileFailureReason,UNKNOWN_WORK_FILE_FAILURE} from "../web-observation-groups";
import {WorkPrompt} from "./WorkPrompt";
import PromptMessage from "./PromptMessage";
import ToolCard from "./ToolCard";
import MarkdownRenderer from "../../components/MarkdownRenderer";

/** 只合并相邻且同组的步骤，过程正文、引导与答复保留其原始顺序。 */
export default function FrozenWorkProcess({reply,renderAttachments}:{reply:NonNullable<Message["frozenReply"]>;renderAttachments:(images:{id:string;name:string}[]|undefined)=>ReactNode}){
  const stopped=reply.terminal && reply.stopSource==="manual";
  const fold=reply.terminal && (stopped || reply.status==="本轮已完成");
  const [open,setOpen]=useState(!fold || !!stopped);
  const seconds=reply.durationMs===undefined?undefined:Math.floor(reply.durationMs/1000);
  const label=seconds===undefined?reply.status:(stopped?"Stoped for ":"Worked for ")+Math.floor(seconds/60)+"m "+seconds%60+"s";
  const groups:WorkProcessItem[][]=[];
  for(const item of reply.process??[]){
    if(fold && !open && !item.prompt)continue;
    const last=groups.at(-1);
    if(item.groupId && last?.[0].groupId===item.groupId)last.push(item);
    else groups.push([item]);
  }
  /** 每个工具仅使用安全展示明细，已回答的问题直接展示冻结文字。 */
  function step(item:WorkProcessItem,i:number){
    if(item.prompt){
      const p=item.prompt;
      return <div key={i} data-work-prompt={p.id} data-prompt-preview={p.content} className="ml-auto max-w-[80%]"><PromptMessage fromThread={!!p.sourceThread}>{renderAttachments(p.images)}<WorkPrompt content={p.content} files={p.fileMentions} skills={p.skillMentions?.map(function skill(m){return {skillRef:m.skillRef,mention:{start:m.start,label:m.label}};})}/></PromptMessage></div>;
    }
    if(item.tool)return <ToolCard key={i} tool={item.tool} content={item.label} detailLines={item.detail?.split("\n")}/>;
    if(item.assistantText)return <MarkdownRenderer key={i} work content={item.label}/>;
    return <div key={i} className="whitespace-pre-wrap text-xs">{item.label}{item.answerRequest?.labels.map(function answer(text,j){return <p key={j}>{text}</p>;})}</div>;
  }
  return <div className="space-y-2">
    {fold && reply.process?.length?<button type="button" data-work-history-fold className="text-xs text-muted" aria-expanded={open} onClick={function toggle(){setOpen(!open);}}>{label} <span aria-hidden="true">{open?"▴":"▾"}</span></button>:reply.status && <p className="text-xs text-muted">{fold?label:reply.status}</p>}
    {groups.map(function group(items,i){
      if(!items[0].groupId)return step(items[0],i);
      const calls=items.filter(function tool(s){return s.tool;});
      const last=calls.at(-1)?.tool,failed=last?.state==="failed";
      const label=failed?calls.length+" 次 "+last.toolName+" 失败 · "+(workFileFailureReason(last)??(last.errorCode==="FILE_NOT_READ"?UNKNOWN_WORK_FILE_FAILURE:last.errorCode??"执行失败")):
        calls.some(function command(s){return s.tool?.toolName==="run_command";})?"Ran commands":last?.resultSummary??items.at(-1)?.label;
      return <details key={items[0].groupId+":"+i}><summary className="cursor-pointer text-xs text-muted">{calls.length > 0 && <Terminal size={14} className="mr-1.5 inline-block align-text-bottom" aria-hidden="true" />}{label}{!failed && calls.length>0 && " · "+calls.length+" 次调用"}</summary>{items.map(step)}</details>;
    })}
  </div>;
}
