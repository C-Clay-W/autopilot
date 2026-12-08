// 右栏专用：只比较所选 Session/Turn/call 的已应用内容快照，不回读当前工作树。
import type { RuntimePorts } from "@autopilot-agent/core";
import { redactPresentationText, type ToolCallItem } from "@autopilot-agent/presentation";
import type { WorkDiffFile } from "../shared/work/work-file-types";
import { selectDiffSections } from "./work-turn-diff";

interface Hunk {oldStart:number;oldLines:number;newStart:number;newLines:number;lines:string[]}
const {structuredPatch}: {structuredPatch(a:string,b:string,oldText:string,newText:string):{hunks:Hunk[]}}=require("diff");

/** 旧历史缺失工具展示事件时，只允许工作区内的相对展示名。 */
export function mutationLabel(path:string){
  if(!path || /^(?:[a-z]+:|[/\\])/i.test(path) || /[\x00-\x1f]/.test(path) || path.split(/[/\\]/).includes(".."))return;
  return redactPresentationText(path);
}
/** blob 存储已验证 SHA；缺失、二进制或非 UTF-8 内容不能作为文本补丁。 */
async function snapshot(store:RuntimePorts["fileMutationStore"],ref:string|undefined,sha:string|null){
  if(sha===null)return "";
  if(!ref || ref!==sha)return;
  const bytes=await store.getBlob(ref);
  if(!bytes || bytes.includes(0))return;
  try{return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);}catch{return;}
}

/** 根据真实 hunk 数据计数，即使源码行本身以多个 +/- 开头也不漏计。 */
function patch(path:string,before:string,after:string,created:boolean):WorkDiffFile{
  const lines=[created?"--- /dev/null":"--- a/"+path,"+++ b/"+path];
  let added=0,removed=0;
  for(const h of structuredPatch(path,path,before,after).hunks){
    lines.push("@@ -"+(h.oldLines?h.oldStart:h.oldStart-1)+","+h.oldLines+" +"+(h.newLines?h.newStart:h.newStart-1)+","+h.newLines+" @@");
    for(const line of h.lines){
      if(line.startsWith("+"))added++;
      if(line.startsWith("-"))removed++;
      lines.push(redactPresentationText(line));
    }
  }
  return {filePath:path,diffText:lines.join("\n"),added,removed};
}

/** 逐调用恢复，再按相同文件的实际调用顺序合并，缺证据的调用保留其安全摘要。 */
export async function readTurnPatch(store:RuntimePorts["fileMutationStore"],sessionId:string,turnId:string,calls:ToolCallItem[], recordedChangesOnly=false){
  const recorded=(await store.listBySession(sessionId)).filter(function original(m){
    return m.sessionId===sessionId && m.turnId===turnId && m.operation!=="undo";
  });
  const mutations=recorded.filter(function applied(m){
    return m.status==="applied" && !m.path.startsWith("ext:") && (!recordedChangesOnly || m.beforeSha!==m.afterSha);
  });
  const files=new Map<string,WorkDiffFile>();
  const byId=new Map(calls.filter(function done(c){return c.turnId===turnId && c.state==="completed";}).map(function entry(c){return [c.callId,c];}));
  const covered=new Set<string>();
  function append(file:WorkDiffFile){
    const previous=files.get(file.filePath);
    if(previous){previous.diffText+="\n"+file.diffText;previous.added+=file.added;previous.removed+=file.removed;previous.unknownStats ||= file.unknownStats;}
    else files.set(file.filePath,file);
  }
  for(const m of mutations.sort(function chronological(a,b){return a.createdAt-b.createdAt;})){
    const label=mutationLabel(m.path);
    if(!label)continue;
    const call=byId.get(m.toolCallId);
    const path=call?.target || label;
    const fallback=call?selectDiffSections([call],"turn",turnId)[0]?.files[0]:undefined;
    const [before,after]=await Promise.all([snapshot(store,m.beforeRef,m.beforeSha),snapshot(store,m.afterRef,m.afterSha)]);
    let file:WorkDiffFile|undefined;
    if(before!==undefined && after!==undefined && m.afterSha)file=patch(path,before,after,m.beforeSha===null);
    if(!file){
      const partial=!fallback || fallback.truncated || /\[diff 已截断\]|…\s*$/.test(fallback.diffText);
      file={filePath:path,unknownStats:!fallback || partial && (call?.diff?.added===undefined || call.diff.removed===undefined),added:fallback?.added??0,removed:fallback?.removed??0,diffText:[fallback?.diffText,partial?"该次变更缺少可验证的完整文本快照；仅能显示已保存的摘要。":undefined].filter(Boolean).join("\n")};
    }
    append(file);
    covered.add(m.toolCallId);
  }
  // 旧账本没有本轮记录时，只用确有增删行的已完成安全补丁证明 Edited。
  if(!recordedChangesOnly || !recorded.length) for(const call of byId.values()){
    if(covered.has(call.callId))continue;
    const file=selectDiffSections([call],"turn",turnId)[0]?.files[0];
    if(file && (!recordedChangesOnly || file.added + file.removed > 0))append({...file,unknownStats:file.truncated && (call.diff?.added===undefined || call.diff.removed===undefined),diffText:file.diffText+(file.truncated || file.diffText.includes("[diff 已截断]")?"\n缺少该次完整快照，已显示保存的补丁摘要。":"")});
  }
  return [...files.values()];
}
