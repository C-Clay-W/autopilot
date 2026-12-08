/** 原生 HTTP 入口保留 TCP 对端地址，远程直连无法用伪造 Host 取得桌面控制。 */
import type {NextApiRequest,NextApiResponse} from "next";
import {execFile} from "node:child_process";
import {join} from "node:path";
import {isLocalSettingsRequest} from "@/lib/settings/settings-request-origin";
import {requireWorkspaceSession} from "@/lib/workspace-host/web-workspace-session";
import {revealWorkFile} from "../../../../../../../desktop/src/worker/work-file-reader";
const loopback=new Set(["127.0.0.1","::1","::ffff:127.0.0.1"]);
export const config={api:{bodyParser:{sizeLimit:"16kb"}}};
/** 本机 TCP 和浏览器同源均成立后校验会话、工作区与普通文件，再启动固定程序。 */
export function createRevealHandler(session=requireWorkspaceSession,select=selectFile){
  return async function reveal(req:NextApiRequest,res:NextApiResponse){
    res.setHeader("Cache-Control","no-store");
    const peer=req.socket.remoteAddress;
    const proxy=req.headers["x-forwarded-for"];
    if(req.method!=="POST" || !loopback.has(peer??"") || req.headers.forwarded || proxy && !loopback.has(String(proxy)))return void res.status(403).end();
    try{
      const headers=new Headers();
      for(const key of ["host","origin","sec-fetch-site"]){const value=req.headers[key];if(typeof value==="string")headers.set(key,value);}
      if(!headers.has("host") || !isLocalSettingsRequest(new Request("http://"+headers.get("host"),{method:"POST",headers})))return void res.status(403).end();
      const {workspaceId,sessionId}=req.query;
      if(typeof workspaceId!=="string" || typeof sessionId!=="string" || !/^[\w-]{1,128}$/.test(sessionId) || typeof req.body?.path!=="string")return void res.status(400).end();
      const ctx=await session(workspaceId,sessionId);
      const path=await revealWorkFile(ctx.workspaceRoot,req.body.path);
      await select(path);
      return void res.json({revealed:true});
    }catch{return void res.status(409).json({error:"无法在本机文件管理器中定位该文件"});}
  };
}
/** 传给系统文件管理器的程序名、开关和参数由宿主确定。 */
async function selectFile(path:string){
    const windows=process.platform==="win32";
    if(!windows && process.platform!=="darwin")throw new Error("WORK_REVEAL_UNAVAILABLE");
    await new Promise<void>(function launch(resolve,reject){
      execFile(windows?join(process.env.SystemRoot!,"explorer.exe"):"/usr/bin/open",windows?['/select,"'+path+'"']:["-R",path],{windowsVerbatimArguments:windows,windowsHide:true,timeout:10000},function completed(error){
        if(error && !(windows && error.code===1))reject(error);else resolve();
      });
    });
}
export default createRevealHandler();
