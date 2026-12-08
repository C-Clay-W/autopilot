/** workspace-scoped 结构化问题回答 Route。 */

import { validateWorkJobRequestSource } from "@/lib/workspace-host/web-workspace-jobs";
import { POST as legacyPost } from "@/app/api/sessions/[id]/questions/route";
import { runWorkspaceSessionRoute } from "@/lib/workspace-host/workspace-session-route";

/** 提交已属于当前工作区 Session 的受限结构化回答。 */
export async function POST(request: Request, { params }: { params: Promise<{ workspaceId: string; sessionId: string }> }) {
  return runWorkspaceSessionRoute(params, function invokeLegacyRoute(_context, sessionId) {
    return legacyPost(request, { params: Promise.resolve({ id: sessionId }) });
  }, { requireWritable: true });
}

/** 只有当前受信会话可按 Turn 与 request 读取自己的逐题已提交答案。 */
export async function GET(request: Request, { params }: { params: Promise<{ workspaceId: string; sessionId: string }> }) {
  const rejected = validateWorkJobRequestSource(request, false);
  if (rejected) return rejected;
  const query = new URL(request.url).searchParams;
  const turnId = query.get("turn");
  const requestId = query.get("request");
  if (!turnId || !requestId || !/^[\w:-]{1,160}$/.test(turnId) || !/^[\w:-]{1,160}$/.test(requestId)) return Response.json({}, { status: 400 });
  return runWorkspaceSessionRoute(params, async function read({ compositionRoot }, sessionId) {
    const ports = compositionRoot.getRuntimePorts?.();
    if (!ports) throw new Error("STORE_UNAVAILABLE");
    const record = await ports.userQuestionStore.getRequest({ sessionId, turnId, requestId });
    const answers = record?.answer?.answers.map(function answer(item) {
      return { id: item.id, text: [...item.selected, ...(item.custom ? [item.custom] : [])].join("；") };
    }) ?? [];
    return Response.json({ answers }, { headers: { "Cache-Control": "no-store" } });
  });
}
