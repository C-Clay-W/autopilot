/** workspace-scoped Session 详情与删除 Route。 */

import {isLocalSettingsRequest} from "@/lib/settings/settings-request-origin";
import { DELETE as legacyDelete, GET as legacyGet } from "@/app/api/sessions/[id]/route";
import { runWorkspaceSessionRoute } from "@/lib/workspace-host/workspace-session-route";

/** 读取已完成统一归属校验的 Session 详情。 */
export async function GET(request: Request, { params }: { params: Promise<{ workspaceId: string; sessionId: string }> }) {
  return runWorkspaceSessionRoute(params, function invokeLegacyRoute(_context, sessionId) {
    return legacyGet(request, { params: Promise.resolve({ id: sessionId }) });
  });
}

/** 验证正文链接的会话归属，只返回状态，避免提前读取或恢复整段历史。 */
export async function HEAD(_request: Request, { params }: { params: Promise<{ workspaceId: string; sessionId: string }> }) {
  const response = await runWorkspaceSessionRoute(params, async function found() { return new Response(null, { status: 204 }); });
  return new Response(null, { status: response.status, headers: { "Cache-Control": "no-store" } });
}

/** 删除已完成统一归属校验的 Session。 */
export async function DELETE(request: Request, { params }: { params: Promise<{ workspaceId: string; sessionId: string }> }) {
  return runWorkspaceSessionRoute(params, function invokeLegacyRoute(_context, sessionId) {
    return legacyDelete(request, { params: Promise.resolve({ id: sessionId }) });
  }, {requireWritable:true});
}

/** 在受信项目的可写会话中修改真实名称，普通会话与分叉共用一个入口。 */
export async function PATCH(request:Request,{params}:{params:Promise<{workspaceId:string;sessionId:string}>}){
  if(!isLocalSettingsRequest(request))return Response.json({error:"仅支持本机同源请求"},{status:403});
  return runWorkspaceSessionRoute(params,async function rename(context,id){
    if(request.headers.get("content-type")?.split(";")[0]!=="application/json")return Response.json({},{status:400});
    const body=await request.json().catch(function invalid(){return null;});
    const title=typeof body?.title==="string"?body.title.trim():"";
    if(!title || title.length>200 || Object.keys(body).length!==1)return Response.json({},{status:400});
    await context.runtime.sessions.rename(id,title);
    return Response.json({title});
  },{requireWritable:true});
}
