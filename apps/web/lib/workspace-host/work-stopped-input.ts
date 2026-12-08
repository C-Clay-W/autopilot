/** 最近手停回合的本人消息重发权限，与设置和恢复入口分开核对。 */
import type {InboxInput} from "@autopilot-agent/core";
import type {SessionMessage} from "../session-store";
/** 读取宿主记录并复核收件箱最终状态；不信任客户端提交的图片或 Skill。 */
export function stoppedInput(messages:SessionMessage[],inputs:InboxInput[],turnId:string|undefined,status:string|undefined,events:readonly {turnId:string;seq:number;event:{type:string}}[]){
  if(!turnId || status!=="interrupted")return;
  const end=events.findLast(function interrupted(e){return e.turnId===turnId && e.event.type==="turn_interrupted";});
  if(!end)return;
  const marker=messages.findLast(function stopped(m){return m.clientRecordId==="manual-stop:"+turnId+":"+end.seq;});
  const id=marker?.editableMessageId;
  if(!id || messages.some(function resent(m){return m.clientRecordId==="resend:"+id;}))return;
  if(!id.startsWith("input:"))return messages.find(function own(m){return m.id===id && m.turnId===turnId && m.role==="user" && !m.origin;});
  const last=inputs.at(-1);
  if(last && id==="input:"+last.inputId && last.origin?.kind!=="thread" && (last.status==="pending" || last.status==="cancelled")){
    return {id,role:"user" as const,turnId,content:last.displayContent??last.content,createdAt:Date.parse(last.createdAt),attachments:last.attachments,selectedSkills:last.selectedSkills};
  }
}
