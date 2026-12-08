/** Git 扫描与所选轮快照走独立的受信只读会话入口。 */
import {selectToolCalls} from "@autopilot-agent/presentation";
import {replayWebPresentation} from "@/lib/runtime-host/web-presentation-adapter";
import {randomUUID} from "node:crypto";
import {createBranchReader} from "../../../../../../../../desktop/src/worker/work-branch-diff";
import {readTurnPatch} from "../../../../../../../../desktop/src/worker/work-turn-patch";
import {isLocalSettingsRequest} from "@/lib/settings/settings-request-origin";
import {runWorkspaceSessionRoute} from "@/lib/workspace-host/workspace-session-route";
const branches=createBranchReader(true);
/** 浏览器离开只释放本次订阅。历史补丁从持久快照派生。 */
export async function GET(request:Request,{params}:{params:Promise<{workspaceId:string;sessionId:string}>}){
  if(!isLocalSettingsRequest(request))return Response.json({},{status:403});
  const q=new URL(request.url).searchParams,scope=q.get("scope"),turn=q.get("turn");
  return runWorkspaceSessionRoute(params,async function load(context,sessionId){
    const headers={"Cache-Control":"no-store"};
    if(turn){
      if(!/^[\w-]{1,128}$/.test(turn))return Response.json({},{status:400});
      const store=context.compositionRoot.getRuntimePorts?.()?.fileMutationStore;
      if(!store)throw new Error("STORE_UNAVAILABLE");
      const state=await context.runtime.turns.getState({sessionId,turnId:turn});
      const events=state.events.filter(function same(e){return e.turnId===turn && e.sessionId===sessionId;});
      const calls=selectToolCalls(replayWebPresentation(events),turn);
      const edited=q.get("edited")==="1";
      if(edited && (!state.turn || !["completed","interrupted","failed","limit_reached"].includes(state.turn.status) ||
        !events.some(function ended(e){return ["turn_completed","turn_interrupted","turn_failed","turn_limit_reached"].includes(e.event.type);}))){
        return Response.json({files:[]},{headers});
      }
      return Response.json({files:await readTurnPatch(store,sessionId,turn,calls,edited)},{headers});
    }
    if(!context.stateRoot || scope!=="Branch" && scope!=="Uncommitted" && scope!=="Unstaged")return Response.json({},{status:400});
    const key=q.get("fileKey")??undefined;
    if(key && !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(key))return Response.json({},{status:400});
    const id=randomUUID();
    function cancel(){branches.cancel(id);}
    request.signal.throwIfAborted();
    request.signal.addEventListener("abort",cancel,{once:true});
    try{return Response.json(await branches.read(context.workspaceRoot,context.stateRoot,key,{scope},id),{headers});}
    finally{request.signal.removeEventListener("abort",cancel);cancel();}
  });
}
