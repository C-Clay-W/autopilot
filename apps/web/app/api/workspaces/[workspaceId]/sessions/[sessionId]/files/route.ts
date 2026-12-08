/** 工作台只读文件入口，沿用 Desktop 路径、类型、预算和文件身份检查。 */
import {listWorkFiles,readWorkFile} from "../../../../../../../../desktop/src/worker/work-file-reader";
import {resolveWorkFile} from "../../../../../../../../desktop/src/worker/work-session-files";
import {workSessionErrorResponse} from "@/lib/workspace-host/work-session-error";
import {isLocalSettingsRequest} from "@/lib/settings/settings-request-origin";
import {runWorkspaceSessionRoute} from "@/lib/workspace-host/workspace-session-route";

/** 会话归属与本机来源均通过后，只接受项目相对路径。 */
export async function GET(request:Request,{params}:{params:Promise<{workspaceId:string;sessionId:string}>}){
  if(!isLocalSettingsRequest(request))return Response.json({error:"仅支持本机同源请求"},{status:403});
  const query=new URL(request.url).searchParams;
  const relative=query.get("path")??"";
  return runWorkspaceSessionRoute(params,async function read(context){
    const offset=Number(query.get("offset")??0);
    const view=query.get("view")??"directory";
    if(!["directory","file","resolve"].includes(view) || !Number.isSafeInteger(offset)||offset<0)return Response.json({},{status:400});
    try{
      const result=view==="resolve"?await resolveWorkFile(context.workspaceRoot,relative):query.get("view")==="file"?await readWorkFile(context.workspaceRoot,relative):await listWorkFiles(context.workspaceRoot,relative,offset);
      return Response.json(result,{headers:{"Cache-Control":"no-store"}});
    }catch(error){
      const code=error instanceof Error?error.message:"";
      if(code==="WORK_FILE_AMBIGUOUS" || code==="WORK_FILE_MISSING" || code==="WORK_FILE_TYPE" || code==="WORK_FILE_ENCODING" || code==="WORK_FILE_SIZE" || code==="WORK_FILE_CHANGED")return workSessionErrorResponse(code);
      return workSessionErrorResponse((error as NodeJS.ErrnoException).code==="ENOENT"?"WORK_FILE_MISSING":"WORK_FILE_PATH");
    }
  });
}

