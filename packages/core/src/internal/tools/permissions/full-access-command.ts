// 完全访问的具体进程操作。审批事实与启动共用 canonical 解析，模型不能指定执行绑定。
import {viteBuildIdentity} from "./vite-build-identity";
import path from "node:path";
import {lstat,readFile,realpath} from "node:fs/promises";
import {resolveFileTarget,resolveExternalTargetRestriction} from "./path-access-policy";
import {assertFileMutationAllowed,assertHostMutationTargetAllowed} from "./mutation-policy";
import {resolveWindowsPackageManagerCommand} from "../process-utils";
import {createToolError,TOOL_ERROR_CODES} from "../tool-error";
import type {ToolActionFacts,ToolExecutionContext} from "../types";

type Input={program:string;args:string[];cwd:string;externalWriteTarget?:string};
export interface LocalCommand {
  kind:"read"|"vite"|"pack";program:string;args:string[];cwd:string;target:string;buildIdentity?:string;restriction?:"allow"|"ask"|"deny";
}
/** 仅接受绝对本地文件或从受信项目解析的固定入口。 */
export async function resolveLocalCommand(input:Input,context:ToolExecutionContext):Promise<LocalCommand|undefined>{
  if(process.platform!=="win32" || context.permissionMode!=="full_access" || !context.workspaceRoot || input.externalWriteTarget)return;
  const {program,args}=input;
  if(program!=="powershell.exe" && program!=="node")return;
  const dir=await resolveFileTarget(context.workspaceRoot,input.cwd);
  if(!dir.exists || dir.isExternal)return;
  const cwd=dir.canonicalTarget;
  if(program==="powershell.exe"){
    if(!process.env.SystemRoot || args.length!==4 || args[0]!=="-NoProfile" || args[1]!=="-NonInteractive" || args[2]!=="-Command")return;
    const match=/^Get-Content -Raw -LiteralPath '([^'\r\n]+)'$/.exec(args[3]);
    if(!match || !/^(?:[A-Za-z]:[\\/])?[^:*?"<>|]+$/.test(match[1]) || /^[\\/]/.test(match[1]))return;
    const file=await resolveFileTarget(context.workspaceRoot,path.resolve(cwd,match[1]));
    if(!file.exists || !(await lstat(file.canonicalTarget)).isFile())return;
    const restriction=await resolveExternalTargetRestriction(context,file,"read_file");
    return {kind:"read",cwd,program:path.join(process.env.SystemRoot,"System32/WindowsPowerShell/v1.0/powershell.exe"),args:[...args.slice(0,3),"Microsoft.PowerShell.Management\\Get-Content -Raw -LiteralPath '"+file.canonicalTarget.replace(/'/g,"''")+"'"],target:file.canonicalTarget,restriction};
  }
  if(!context.workspaceTrusted || process.env.NODE_OPTIONS || process.env.NODE_PATH || process.env.NODE_V8_COVERAGE || process.env.NODE_COMPILE_CACHE)return;
  if(args.length===2 && /^(?:(?:\.\.\/)+|\.\/)?node_modules\/vite\/bin\/vite\.js$/.test(args[0]) && args[1]==="build"){
    const entry=await resolveFileTarget(context.workspaceRoot,path.resolve(cwd,args[0]));
    if(!entry.exists || entry.isExternal || path.relative(entry.absolutePath,entry.canonicalTarget)!=="" || !(await lstat(entry.canonicalTarget)).isFile())return;
    const manifest=await resolveFileTarget(context.workspaceRoot,path.join(path.dirname(entry.canonicalTarget),"../package.json"));
    if(manifest.isExternal || !manifest.exists)return;
    try{
      const pkg=JSON.parse(await readFile(manifest.canonicalTarget,"utf8"));
      if(pkg.name!=="vite" || !["bin/vite.js","./bin/vite.js"].includes(pkg.bin?.vite))return;
    }catch{return;}
    const buildIdentity=await viteBuildIdentity(dir.canonicalWorkspace,cwd,entry.canonicalTarget);
    return {kind:"vite",buildIdentity,cwd,program:process.execPath,args:[entry.canonicalTarget,"build"],target:entry.canonicalTarget};
  }
  if(!path.isAbsolute(args[0]??"") || args[1]!=="pack" || args[2]!=="--ignore-scripts" || !(args.length===3 || args.length===4 && args[3]==="--loglevel=error"))return;
  let npm;
  try{npm=resolveWindowsPackageManagerCommand("npm",[]);}catch{/* 继续核验显式的系统安装。 */}
  if(!npm || path.relative(args[0],npm.args[0])!==""){
    const base=process.env.ProgramFiles;
    if(!base || !/^[a-z]:\\Program Files$/i.test(base))return;
    const systemCli=path.join(base,"nodejs/node_modules/npm/bin/npm-cli.js");
    if(path.relative(systemCli,args[0])!=="")return;
    const physical=await realpath(systemCli).catch(function missing(){return "";});
    if(!physical || path.relative(systemCli,physical)!=="" || !(await lstat(physical)).isFile())return;
    npm={executable:process.execPath,args:[physical]};
  }
  const manifest=await resolveFileTarget(context.workspaceRoot,path.join(cwd,"package.json"));
  if(manifest.isExternal || !manifest.exists)return;
  let pkg;
  try{pkg=JSON.parse(await readFile(manifest.canonicalTarget,"utf8"));}catch{return;}
  if(!pkg || typeof pkg.name!=="string" || !/^(?:@[a-z0-9_-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg.name) || typeof pkg.version!=="string" || !/^[0-9][0-9A-Za-z.+-]*$/.test(pkg.version))return;
  const archive=await resolveFileTarget(context.workspaceRoot,path.join(cwd,pkg.name.replace(/^@/,"").replace("/","-")+"-"+pkg.version+".tgz"));
  if(archive.isExternal || path.relative(archive.absolutePath,archive.canonicalTarget)!=="")return;
  if(archive.exists){const info=await lstat(archive.canonicalTarget);if(!info.isFile() || info.nlink!==1)return;}
  await assertHostMutationTargetAllowed(context,archive.canonicalTarget);
  return {kind:"pack",cwd,program:npm.executable,args:[npm.args[0],...args.slice(1),"--offline","--workspaces=false","--logs-max=0","--update-notifier=false","--prefix",cwd,"--pack-destination",cwd],target:archive.canonicalTarget};
}

/** 具体操作覆盖通用 unknown 风险，外部读取继续遵守原目标的权限规则。 */
export function localCommandFacts(local:LocalCommand|undefined):Partial<ToolActionFacts>{
  if(!local)return {};
  const read=local.kind==="read";
  return {localCommand:local,effect:read?"none":"workspace",risk:read?"read_only":"workspace_mutating",externalRestriction:local.restriction,
    ...(local.restriction==="deny"?{hardDenyReason:"该文件的外部读取被规则拒绝"}:{})};
}

/** 返回与已核实操作相符的审批理由。 */
export function localCommandReason(local:LocalCommand){
  return {read:"读取单个已核对路径的文件",vite:"执行受信工作区的 Vite 构建配置",pack:"禁用脚本并在当前包目录写入本地归档"}[local.kind];
}

/** 启动前重新核对路径、限制与参数；任何变化都要求重新授权。 */
export async function checkedLocalCommand(input:Input,context:ToolExecutionContext){
  const bound=context.localCommand;
  if(!bound)return;
  const actual=await resolveLocalCommand(input,context);
  if(!actual || JSON.stringify(actual)!==JSON.stringify(bound) || actual.restriction==="deny")throw createToolError(TOOL_ERROR_CODES.APPROVAL_MISMATCH,"命令目标或读取规则已改变");
  if(actual.kind!=="read")assertFileMutationAllowed(context);
  return actual;
}
