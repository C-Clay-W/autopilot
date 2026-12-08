// Web 与 Desktop 共用的受限工作区文件读取。
import {open,opendir,realpath,stat} from "node:fs/promises";
import path from "node:path";
import type { DirectoryPage } from "../shared/work/work-file-types";
import {validWorkPath,workFileKind} from "../shared/work/work-file-path";

/** 每次访问核实真实根、规范目标和原始授权范围。 */
export async function resolveTarget(root:string,relative:string){
  if(relative && !validWorkPath(relative))throw new Error("WORK_FILE_PATH");
  const base=await realpath(root);
  if(path.relative(path.resolve(root),base))throw new Error("WORK_FILE_PATH");
  const target=await realpath(path.join(base,relative));
  const child=path.relative(base,target);
  if(path.isAbsolute(child) || child===".." || child.startsWith(".."+path.sep))throw new Error("WORK_FILE_PATH");
  return target;
}
/** 迭代一层，最多向渲染进程传输 100 项。 */
export async function listWorkFiles(root:string,relative:string,offset:number){
  const target=await resolveTarget(root,relative);
  const entries: DirectoryPage["entries"] = [];
  let index=0,next:number|undefined;
  for await(const entry of await opendir(target)){
    if(index++<offset)continue;
    if(entries.length===100){next=offset+100;break;}
    const child=(relative?relative+"/":"")+entry.name;
    let directory=entry.isDirectory();
    if(entry.isSymbolicLink()){try{directory=(await stat(await resolveTarget(root,child))).isDirectory();}catch{}}
    entries.push({name:entry.name,path:child,directory});
  }
  if(await resolveTarget(root,relative)!==target)throw new Error("WORK_FILE_PATH");
  return {entries,next};
}
/** 从已核实的打开句柄读取，限制字节并拒绝二进制及非法 UTF-8。 */
export async function readWorkFile(root:string,relative:string,limit=2*1024*1024){
  if(!workFileKind(relative))throw new Error("WORK_FILE_TYPE");
  const target=await resolveTarget(root,relative);
  if(!workFileKind(path.basename(target)))throw new Error("WORK_FILE_TYPE");
  const expected=await stat(target,{bigint:true});
  if(!expected.isFile())throw new Error("WORK_FILE_TYPE");
  const file=await open(target,"r");
  try{
    const info=await file.stat({bigint:true});
    if(info.ino!==expected.ino || info.dev!==expected.dev || await resolveTarget(root,relative)!==target)throw new Error("WORK_FILE_PATH");
    if(info.size>limit)throw new Error("WORK_FILE_SIZE");
    const bytes=Buffer.alloc(Number(info.size)+1);
    let length=0;
    while(length<bytes.length){
      const {bytesRead}=await file.read(bytes,length,bytes.length-length,length);
      if(!bytesRead)break;
      length+=bytesRead;
    }
    if(length===bytes.length)throw new Error("WORK_FILE_CHANGED");
    const confirmed=await stat(await resolveTarget(root,relative),{bigint:true});
    if(confirmed.dev!==info.dev || confirmed.ino!==info.ino)throw new Error("WORK_FILE_CHANGED");
    const data=bytes.subarray(0,length);
    if(data.includes(0))throw new Error("WORK_FILE_TYPE");
    try{return {path:path.relative(root,target).split(path.sep).join("/"),text:new TextDecoder("utf-8",{fatal:true}).decode(data)};}
    catch{throw new Error("WORK_FILE_ENCODING");}
  }finally{await file.close();}
}

/** 系统文件管理器只接收确实位于工作区内的普通文件。 */
export async function revealWorkFile(root:string,relative:string){
  const target=await resolveTarget(root,relative);
  if(!(await stat(target)).isFile())throw new Error("WORK_FILE_TYPE");
  if(await resolveTarget(root,relative)!==target)throw new Error("WORK_FILE_CHANGED");
  return target;
}
