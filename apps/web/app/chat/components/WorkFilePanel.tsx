/** Web 文件面板将受信会话 HTTP 能力接到两端共用的只读阅读器。 */
"use client";
import {WorkFiles,type WorkFileLocation} from "../../../../desktop/src/renderer/browser/WorkFiles";
export default function WorkFilePanel({url,visible,location,consumed,add}:{url:string;visible:boolean;location?:WorkFileLocation;consumed():void;add(path:string):void}){
  /** 服务器返回白名单原因，文件正文及目录均不缓存。 */
  async function request(view:string,path:string,offset=0){
    const response=await fetch(url+"?"+new URLSearchParams({view,path,offset:String(offset)}),{cache:"no-store"});
    const data=await response.json();
    if(!response.ok)throw new Error(response.status===403?"WORK_TRUST_REQUIRED":response.status===404 && data.code==="WORKSPACE_SESSION_NOT_FOUND"?"WORK_FILE_SCOPE":data.code);
    return data;
  }
  if(!visible || !url)return null;
  return <WorkFiles key={url} scope={url} initialTree location={location} consumed={consumed} port={{
    list(path,offset){return request("directory",path,offset);},
    read(path){return request("file",path);},
    resolve(path){return request("resolve",path);},
    copy(path){return navigator.clipboard.writeText(path);},add
  }}/>;
}
