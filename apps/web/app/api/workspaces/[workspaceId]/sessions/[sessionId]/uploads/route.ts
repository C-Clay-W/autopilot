/** workspace-scoped 会话图片上传 Route。 */

import { validateWorkJobRequestSource } from "@/lib/workspace-host/web-workspace-jobs";
import { POST as legacyPost } from "@/app/api/sessions/[id]/uploads/route";
import { runWorkspaceSessionRoute } from "@/lib/workspace-host/workspace-session-route";

/** 枚举已提交图片，只返回本会话可展示的元数据。 */
export async function GET(request:Request,{params}:{params:Promise<{workspaceId:string;sessionId:string}>}){
  const rejected=validateWorkJobRequestSource(request,false);
  if(rejected)return rejected;
  return runWorkspaceSessionRoute(params,async function list({runtime},sessionId){
    const cursor=Number(new URL(request.url).searchParams.get("cursor")??0);
    const page=await runtime.sessions.listAttachments({sessionId,cursor,limit:100});
    return Response.json({...page,items:page.items.map(function publicImage({id,name,mimeType,bytes}){return {id,name,mimeType,bytes};})});
  });
}

/** 保存当前工作区 Session 的图片附件。 */
export async function POST(request: Request, { params }: { params: Promise<{ workspaceId: string; sessionId: string }> }) {
  return runWorkspaceSessionRoute(params, function invokeLegacyRoute(_context, sessionId) {
    return legacyPost(request, { params: Promise.resolve({ id: sessionId }) });
  }, { requireWritable: true });
}
