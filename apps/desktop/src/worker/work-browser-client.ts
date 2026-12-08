// 原生工具的浏览器请求经 Worker 私有管道发送，权限与动作均取自 Core 绑定。
import { randomUUID } from "node:crypto";
import type { BrowserCapability } from "@autopilot-agent/core";
const waiting=new Map<string,{resolve(value:unknown):void;reject(error:Error):void}>();
process.on("message",function result(m:{browserResult?:string;value?:unknown;error?:string}){
  if(!m.browserResult)return;const call=waiting.get(m.browserResult);if(!call)return;
  waiting.delete(m.browserResult);if(m.error)call.reject(new Error(m.error));else call.resolve(m.value);
});
/** 导航由 Main 完成后回执；历史预览失败留在原消息可重试。 */
export function navigatePreview(previewUrl:string,previewSession:string):Promise<unknown>{
  const id=randomUUID();
  return new Promise(function open(resolve,reject){
    waiting.set(id,{resolve,reject});
    process.send?.({previewUrl,previewSession,previewRequest:id});
  });
}
export const workBrowser:BrowserCapability={
  confirmsDocument:true,managesApprovals:true,
  async request(binding,callId,operation,signal,authorization){
    if(!process.connected || signal?.aborted)throw new Error("BROWSER_CANCELLED");
    const id=randomUUID();
    function abort(){process.send?.({browserCancel:id});}
    signal?.addEventListener("abort",abort,{once:true});
    try{return await new Promise(function submit(resolve,reject){waiting.set(id,{resolve,reject});process.send?.({browserRequest:id,binding,callId,operation,authorization});});}
    finally{signal?.removeEventListener("abort",abort);waiting.delete(id);}
  },
  async endTurn(binding){process.send?.({browserEnd:binding});}
};


