/** Work 回复分叉写入入口，先校验来源与工作区归属。 */
import { validateWorkJobRequestSource } from "@/lib/workspace-host/web-workspace-jobs";
import { runWorkspaceSessionRoute } from "@/lib/workspace-host/workspace-session-route";
/** 查询可分叉回复，页面据此显示按钮。 */
export async function GET(request:Request,{params}:{params:Promise<{workspaceId:string;sessionId:string}>}){
  const rejected=validateWorkJobRequestSource(request,false);
  if(rejected)return rejected;
  const cursor=Number(new URL(request.url).searchParams.get("cursor")??0);
  return runWorkspaceSessionRoute(params,async function points({runtime},sessionId){return Response.json(await runtime.sessions.listForkPoints({sessionId,cursor,limit:100}),{headers:{"Cache-Control":"no-store"}});},{requireWritable:true});
}

export async function POST(request: Request, { params }: {
    params: Promise<{
        workspaceId: string;
        sessionId: string;
    }>;
}) {
    const rejected = validateWorkJobRequestSource(request, true);
    if (rejected)
        return rejected;
    return runWorkspaceSessionRoute(params, async function fork({ runtime }, sessionId) {
        const body = await request.json().catch(function invalid() { return null; });
        if (!body || typeof body.requestId !== "string" || typeof body.atTurnId !== "string" || !body.atTurnId || Object.keys(body).some(k => k !== "atTurnId" && k !== "requestId"))
            return Response.json({}, { status: 400 });
        try {
            return Response.json(await runtime.sessions.fork({ sourceSessionId: sessionId, atTurnId: body.atTurnId, requestId: body.requestId }));
        }
        catch (error) {
            const code = (error as {
                code?: string;
            }).code;
            return Response.json({}, { status: code === "INVALID_INPUT" ? 400 : code === "TURN_NOT_FOUND" || code === "SESSION_NOT_FOUND" ? 404 : ["TURN_NOT_RESUMABLE", "SESSION_MODE_MISMATCH", "TURN_FROZEN_MISMATCH", "CANONICAL_MESSAGE_INVALID"].includes(code ?? "") ? 409 : 500 });
        }
    }, { requireWritable: true });
}
