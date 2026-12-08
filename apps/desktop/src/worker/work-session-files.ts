// 受信 Worker 的文件树和预览只读取经过真实路径与文件身份复核的目标。
import {listWorkspaceFiles} from "@autopilot-agent/core";
import {boundedFileText,fitFileMentionContext,formatFileMentionContent,type FileMentionReference} from "../../../cli/src/file-mention-budget";
import {stat} from "node:fs/promises";
import path from "node:path";
import {validWorkPath,workFileKind} from "../shared/work/work-file-path";

import {resolveTarget,readWorkFile} from "./work-file-reader";
export {listWorkFiles,readWorkFile,revealWorkFile} from "./work-file-reader";

/** 接收树中的结构化路径，摘录与最终预算使用 CLI 原实现。 */
export async function prepareWorkFiles(root:string,content:string,mentions:{path:string;start:number}[]){
  const sections:FileMentionReference[]=[],notices:string[]=[];
  for(const path of new Set(mentions.map(function selected(m){return m.path;}))){
    try{
      const file=await readWorkFile(root,path,8*1024*1024);
      const bounded=boundedFileText(file.text);
      sections.push({path,label:bounded.label,excerpt:bounded.content});
    }catch(e){notices.push("@"+path+(String(e).includes("WORK_FILE_SIZE")?" 超过 8 MiB，已跳过":" 无法读取，已跳过"));}
  }
  return {content:formatFileMentionContent(content,fitFileMentionContext(content,sections)),notices};
}
/** 优先解析工作区相对路径；仅在裸文件名唯一且索引完整时采用子目录匹配。 */
export async function resolveWorkFile(root:string,relative:string){
  if(!validWorkPath(relative) || !workFileKind(relative))throw new Error("WORK_FILE_TYPE");
  try{
    const target=await resolveTarget(root,relative);
    if((await stat(target)).isFile())return relative;
  }catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw new Error("WORK_FILE_PATH");}
  if(relative.includes("/"))throw new Error("WORK_FILE_MISSING");
  const index=await listWorkspaceFiles({workspaceRoot:root});
  const matches=index.files.filter(function same(p){return path.basename(p)===relative;});
  if(index.truncated || matches.length>1)throw new Error("WORK_FILE_AMBIGUOUS");
  if(!matches.length)throw new Error("WORK_FILE_MISSING");
  return matches[0];
}
/** 自动文件名入口只接纳仍存在的变更文档。 */
export async function existingMarkdown(root:string,relative:string){
  if(workFileKind(relative)!=="markdown")return;
  try{const target=await resolveTarget(root,relative);if(workFileKind(target)==="markdown" && (await stat(target)).isFile())return relative;}catch{}
}
