/** Work 输入栏的当前选择。服务端核对本机来源、工作区归属及模型能力后保存。 */
import { createNodeSettingsLoader, createNodeUserSettingsService } from "@autopilot-agent/adapters";
import {workModelMenu,workModelEffort} from "@/lib/settings/work-model-menu";
import type { SessionRunConfig } from "@autopilot-agent/core";
import { isLocalSettingsRequest } from "@/lib/settings/settings-request-origin";
import { toWorkspaceErrorResponse } from "@/lib/workspace-host/web-workspace-server";
import { requireWorkspaceSession } from "@/lib/workspace-host/web-workspace-session";

type Params={params:Promise<{workspaceId:string}>};

/** 草稿读取用户刚保存的值，已有会话只读取自己的配置。响应只含菜单需要的公开字段。 */
async function run(request:Request,{params}:Params){
  if(!isLocalSettingsRequest(request))return Response.json({error:"仅支持本机同源设置请求"},{status:403});
  const sessionId=new URL(request.url).searchParams.get("sessionId");
  if(sessionId!==null && !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId))return Response.json({error:"会话标识无效"},{status:400});
  try{
    const context=await requireWorkspaceSession((await params).workspaceId,sessionId??undefined);
    const session=sessionId?await context.runtime.sessions.get(sessionId):undefined;
    const user=createNodeUserSettingsService();
    const settings=createNodeSettingsLoader().load(context.workspaceRoot).settings;
    const project=await context.runtime.projects.get(context.projectId);
    let config:SessionRunConfig=session?(session.defaultRunConfig??{}):await user.readSessionDefaults();
    const fallbackProfile=project?.defaultRunConfig?.reasoningProfile ?? settings.reasoningProfile;
    const catalog=workModelMenu(settings,fallbackProfile);
    /** 依次继承会话、项目与 Runtime 缺省值，菜单始终依据实际模型能力。 */
    function view(){
      const model=config.modelRef??project?.defaultRunConfig?.modelRef??settings.modelRef;
      const selected=catalog.find(function same(m){return m.provider===model?.provider && m.modelId===model?.modelId;});
      const effort=config.reasoningProfile?.effort??project?.defaultRunConfig?.reasoningProfile?.effort??settings.reasoningProfile?.effort??selected?.defaultEffort;
      const supported=selected ? workModelEffort(selected,effort) : undefined;
      return {workspaceDirectory:context.workspaceRoot,models:catalog,model,effort:supported,efforts:selected?.efforts??[],permissionMode:config.permissionMode??project?.defaultRunConfig?.permissionMode??"ask"};
    }
    if(request.method==="POST"){
      const invalid=function invalid(){return Response.json({error:"选择无效或与当前模型不兼容"},{status:400});};
      if(request.headers.get("content-type")?.split(";")[0]!=="application/json")return invalid();
      const body=await request.json().catch(function invalidBody(){return null;});
      if(!body || typeof body!=="object" || Object.keys(body).length!==1)return invalid();
      if(session && (await context.runtime.turns.getState({sessionId:session.id})).readOnlyReason)return Response.json({error:"会话只读"},{status:409});
      let adjusted:Pick<SessionRunConfig,"reasoningProfile">|undefined;
      let choice:Parameters<typeof user.saveSessionSelection>[0];
      if("permissionMode" in body){
        const mode=body.permissionMode;
        if(mode!=="ask" && mode!=="full_access" && mode!=="auto_approve")return invalid();
        if(session && (session.activeTurnId || (await context.runtime.turns.getExecutionState({sessionId:session.id}))?.waiting))return Response.json({error:"请在回合结束后调整权限"},{status:409});
        choice={permissionMode:mode};config={...config,...choice};
      }else if("modelRef" in body){
        const model=catalog.find(function same(m){return m.provider===body.modelRef?.provider && m.modelId===body.modelRef?.modelId;});
        if(!model || model.disabled || !body.modelRef || Object.keys(body.modelRef).length!==2)return invalid();
        const profile=config.reasoningProfile ?? fallbackProfile;
        const next=workModelEffort(model,profile?.effort);
        adjusted={reasoningProfile:next ? {...profile,effort:next} : undefined};
        choice={modelRef:{provider:model.provider,modelId:model.modelId}};config={...config,modelRef:choice.modelRef,...adjusted};
      }else if("effort" in body){
        const effort=view().efforts.find(function equal(value){return value===body.effort;});
        if(!effort)return invalid();
        choice={effort};config={...config,reasoningProfile:{...config.reasoningProfile,effort}};
      }else return invalid();
      await user.saveSessionSelection(choice,session?async function applySession(){
        const latest=await context.runtime.sessions.get(session.id);
        if(!latest || latest.projectId!==context.projectId || latest.productMode==="chat")throw Object.assign(new Error(),{code:"WORKSPACE_SESSION_NOT_FOUND"});
        if("permissionMode" in choice && (latest.activeTurnId || (await context.runtime.turns.getExecutionState({sessionId:session.id}))?.waiting))throw Object.assign(new Error(),{code:"TURN_ALREADY_RUNNING"});
        const delta="modelRef" in choice?{modelRef:choice.modelRef}:"effort" in choice?{reasoningProfile:{...latest.defaultRunConfig?.reasoningProfile,effort:choice.effort}}:{permissionMode:choice.permissionMode};
        config={...latest.defaultRunConfig,...delta,...adjusted};
        return context.runtime.sessions.setDefaultRunConfig(session.id,config);
      }:undefined);
    }
    return Response.json(view(),{headers:{"Cache-Control":"no-store"}});
  }catch(error){return toWorkspaceErrorResponse(error);}
}
export {run as GET,run as POST};
