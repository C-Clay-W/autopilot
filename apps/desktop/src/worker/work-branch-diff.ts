// 在宿主内按精确 Git 对象和 index 读取差异，未跟踪文件由 git 枚举。
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { open, realpath, lstat, readFile, readlink, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import type { BranchDiff, GitComparison, WorkDiffFile } from "../shared/work/work-file-types";

type Fingerprint = { hash:string; lines:number; modified?:boolean; deleted?:boolean };
/** 相同扫描共用一次读取；最后一个订阅离开即中止 Git、流和指纹写入。 */
export function createBranchReader(restrictToWorkspace=false){
  const scans=new Map<string,{controller:AbortController;result:Promise<BranchDiff>;readers:Set<string>}>();
  let tail=Promise.resolve();
  function cancel(id?:string){
    for(const [key,scan] of scans){
      if(id!==undefined && !scan.readers.delete(id))continue;
      if(id===undefined || !scan.readers.size){scans.delete(key);scan.controller.abort();}
    }
  }
  function read(directory:string,stateRoot:string,fileKey:string|undefined,comparison:GitComparison|undefined,id:string){
    const key=JSON.stringify([directory,stateRoot,comparison?.scope??"Branch",fileKey]);
    let scan=scans.get(key);
    if(!scan){
      const controller=new AbortController();
      const result=tail.then(function start(){controller.signal.throwIfAborted();return readBranchDiff(directory,stateRoot,fileKey,comparison,controller.signal,restrictToWorkspace);});
      scan={controller,result,readers:new Set()};scans.set(key,scan);
      // 每个宿主只同时读取一份工作树，保留原指纹文件的提交顺序。
      function finished(){if(scans.get(key)===scan)scans.delete(key);}
      tail=result.then(finished,finished);
    }
    scan.readers.add(id);
    return scan.result;
  }
  return {read,cancel};
}
/** 由 git 给出仓库根和文件清单，使用固定参数避免外部 diff 程序。 */
export async function readBranchDiff(directory:string,stateRoot:string,fileKey?:string,comparison?:GitComparison,signal?:AbortSignal,restrictToWorkspace=false):Promise<BranchDiff> {
  /** 参数直接传给 git，路径参数总是在双横线之后。 */
  async function git(...args:string[]) {
    signal?.throwIfAborted();
    const child=spawn("git",["--literal-pathspecs","-c","core.fsmonitor=false","-C",directory,...args],{signal,windowsHide:true,stdio:["ignore","pipe","ignore"]});
    const chunks:Buffer[]=[];
    return new Promise<string>(function collect(resolve,reject){
      child.stdout.on("data",function chunk(bytes:Buffer){chunks.push(bytes);});
      child.once("error",reject);child.once("close",function done(code){if(code===0)resolve(Buffer.concat(chunks).toString("utf8"));else reject(new Error("WORK_BRANCH_UNAVAILABLE"));});
    });
  }
  try {const top=(await git("rev-parse","--show-toplevel")).trim();if(!restrictToWorkspace || !relative(directory,top))directory=top;} catch {signal?.throwIfAborted();return {label:"当前工作区不是 Git 工作树",files:[]};}
  const scope=comparison?.scope ?? "Branch";
  let head="";
  try {head=(await git("rev-parse","--verify","HEAD")).trim();} catch {signal?.throwIfAborted();if(scope==="Branch")return {label:"暂无基准提交",files:[]};}
  const base=head || (await git("hash-object","-t","tree","--stdin")).trim();
  const args=scope==="Unstaged"?[]:[base];
  const branch=scope==="Branch"?((await git("branch","--show-current")).trim() || "分离 HEAD")+" · "+head.slice(0,8)
    :(scope==="Unstaged"?"index":head?head.slice(0,8):"空树")+" → 工作目录";
  const files:WorkDiffFile[]=[];
  const paths=fileKey?[]:(await git("diff","--relative","--no-ext-diff","--no-textconv","--no-renames","--name-only","-z",...args,"--",".")).split("\0").filter(Boolean);
  for(const filePath of paths){
    const diffText=await git("diff","--relative","--no-ext-diff","--no-textconv","--no-renames",...args,"--",filePath);
    const counts=(await git("diff","--relative","--no-ext-diff","--no-textconv","--numstat","--no-renames",...args,"--",filePath)).split("\t");
    files.push({filePath,diffText,unknownStats:counts[0]==="-",added:Number(counts[0])||0,removed:Number(counts[1])||0});
  }
  const indexPath=join(stateRoot,"work-branch-"+createHash("sha256").update(directory).digest("hex")+".json");
  let prior:Record<string,Fingerprint>={};
  if(scope==="Branch")try {prior=JSON.parse(await readFile(indexPath,"utf8"));}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
  const next:Record<string,Fingerprint>=Object.create(null);
  for(const filePath of (await git("ls-files","--others",...(scope==="Branch"?[]:["--exclude-standard"]),"-z","--",".")).split("\0").filter(Boolean)){
    signal?.throwIfAborted();
    const pathHash=createHash("sha256").update(filePath).digest("hex");
    if(fileKey && !fileKey.startsWith(pathHash+":"))continue;
    const path=join(directory,filePath);
    const parent=relative(directory,await realpath(dirname(path)));
    if(parent===".." || parent.startsWith(".."+sep) || isAbsolute(parent))continue;
    const stat=await lstat(path);
    if(!stat.isFile()&&!stat.isSymbolicLink())continue;
    const hash=createHash("sha256");let lines=0,size=0,last=-1,preview=Buffer.alloc(0),binary=false;
    const full:Buffer[]=[];
    // 普通文件只读复核过的句柄，防止从 lstat 到打开之间的路径替换。
    const handle=stat.isFile()?await open(path,"r"):undefined;
    try{
    if(handle){
      const actual=await handle.stat(),inside=relative(directory,await realpath(path));
      if(actual.ino!==stat.ino || actual.dev!==stat.dev || isAbsolute(inside) || inside===".." || inside.startsWith(".."+sep))continue;
    }
    const chunks=handle?handle.createReadStream({autoClose:false,signal}):[Buffer.from(await readlink(path))];
    for await(const raw of chunks){const bytes=Buffer.from(raw);size+=bytes.length;hash.update(bytes);if(bytes.includes(0)){binary=true;full.length=0;}if(fileKey && !binary)full.push(bytes);for(const byte of bytes)if(byte===10)lines++;if(bytes.length)last=bytes[bytes.length-1];if(preview.length<8192)preview=Buffer.concat([preview,bytes.subarray(0,8192-preview.length)]);}
    }finally{await handle?.close();}
    const current:Fingerprint={hash:hash.digest("hex"),lines:binary?0:lines+Number(last!==-1&&last!==10)};next[filePath]=current;
    const key=pathHash+":"+current.hash;
    if(fileKey && fileKey!==key)throw new Error("WORK_BRANCH_SNAPSHOT_CHANGED");
    const old=Object.hasOwn(prior,filePath)?prior[filePath]:undefined;
    current.modified=!!old && (old.modified || old.deleted || old.hash!==current.hash);
    const label=scope!=="Branch"?"未跟踪文件":current.modified?"已修改（依据先前工作树记录）":"相对 HEAD 新增";
    files.push({filePath,unknownStats:binary,fileKey:!fileKey && !binary && size>8192?key:undefined,snapshot:current.modified?"modified":"added",diffText:label+"\n"+(binary?"二进制文件":fileKey?Buffer.concat(full).toString("utf8"):preview.toString("utf8")+(size>8192?"\n（列表摘要，展开读取完整文本）":"")),added:current.lines,removed:0});
  }
  if(fileKey){if(!files.length)throw new Error("WORK_BRANCH_SNAPSHOT_CHANGED");return {label:branch,files};}
  if(scope!=="Branch")return {label:branch,files};
  const tracked=new Set(paths);
  for(const [filePath,old] of Object.entries(prior))if(!Object.hasOwn(next,filePath)&&!tracked.has(filePath)){
    // 已提交的文件从未跟踪对照移除，无需显示为删除。
    if(!(await git("ls-tree","-z",head,"--",filePath))){next[filePath]={...old,deleted:true};files.push({filePath,snapshot:"deleted",diffText:"已删除（依据先前工作树记录）",added:0,removed:old.lines});}
  }
  signal?.throwIfAborted();
  const temp=indexPath+"."+randomUUID();
  try{await writeFile(temp,JSON.stringify(next),{signal});signal?.throwIfAborted();await rename(temp,indexPath);}
  finally{await unlink(temp).catch(function cleaned(e){if(e.code!=="ENOENT")throw e;});}
  return {label:branch,files};
}


