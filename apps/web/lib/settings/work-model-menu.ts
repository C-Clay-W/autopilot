/** Work 模型菜单与新会话沿用相同的能力和强度回退规则。 */
import type {ReasoningEffort,ResolvedAutopilotSettings,RunConfig,SessionRunConfig} from "@autopilot-agent/core";
import {z} from "zod";
import {loadCore} from "../core-loader";
import {WORK_MODEL_LOOKUP_TOOL,workModelCatalog} from "../workspace-host/web-thread-capability";
const firstPartyEfforts:readonly ReasoningEffort[]=["none","low","medium","high","max"];

/** 只暴露已配置模型及公开能力，标记无法执行 Work 的组合。 */
export function workModelMenu(settings:ResolvedAutopilotSettings,fallbackProfile:SessionRunConfig["reasoningProfile"]){
    const models=workModelCatalog(settings);
    const configured=settings.modelCandidates.length ? settings.modelCandidates : settings.availableModels;
    return models.filter(function configuredModel(ref){
      return ref.provider===settings.modelRef?.provider && ref.modelId===settings.modelRef.modelId || configured.includes(ref.provider+"/"+ref.modelId) || ref.provider==="firstParty" && configured.includes(ref.modelId);
    }).map(function supported(ref){
      const route=settings.providerRoutes[ref.provider];
      const capability=route?loadCore().resolveRouteModelCapability(route,ref.modelId):undefined;

      const efforts=capability?.supportedReasoningEfforts ?? (ref.provider==="firstParty"?firstPartyEfforts:[]);
      return {...ref,disabled:capability?.supportsToolCalls===false || !efforts.length && !!fallbackProfile?.effort,efforts,defaultEffort:capability?.defaultReasoningEffort ?? (efforts.includes("medium")?"medium":efforts[0])};
    });
}

/** 保留兼容的选择，缺失或不兼容时使用目标模型的默认档位。 */
export function workModelEffort(model:ReturnType<typeof workModelMenu>[number],effort?:ReasoningEffort){
  return effort && model.efforts.includes(effort) ? effort : model.defaultEffort;
}

/** 按完整引用、模型 ID 或连续词匹配，如「6 Luna」匹配「gpt-6-luna」。 */
function modelSearchKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s/_.-]+/g,"-").replace(/^-|-$/g,"");
}

/** 向受信 Work 回合提供与模型菜单同源的有界只读查询。 */
export function createWorkModelLookup(settings: ResolvedAutopilotSettings, previous?: RunConfig["hostToolsLoader"]): NonNullable<RunConfig["hostToolsLoader"]> {
  const models = workModelMenu(settings,settings.reasoningProfile)
    .filter(function enabled(model) { return !model.disabled; })
    .map(function publicRef({provider,modelId,defaultEffort}) { return {provider,modelId,defaultEffort}; });
  return async function loadModelLookup(binding) {
    const existing = await previous?.(binding);
    return {...existing,tools:[...(existing?.tools ?? []),{
      name: WORK_MODEL_LOOKUP_TOOL,
      description: "查询当前 Web Work 可用于创建协作会话的模型。用户说简称（例如 6 Luna）时，先用其原话查询。仅有一项时，将返回的 provider 和 modelId 传给 create_thread，用户未指定强度时可用 defaultEffort。多项时请用户选择，零项时提示未配置；不要猜测模型 ID。",
      inputSchema: z.object({query:z.string().trim().min(1).max(160)}).strict(),
      metadata: {effect:"none",destructive:false,concurrency:{max:1},retry:{safe:true}},
      /** 工具仅查询配置，不申请权限或创建会话。 */
      createActionFacts() {
        return {toolName:WORK_MODEL_LOOKUP_TOOL,effect:"none",destructive:false,operation:"查询可用于协作的模型",risk:"read_only"};
      },
      /** 优先返回精确匹配，其次匹配连续词；最多返回 20 项公开模型引用。 */
      async execute({query}: {query:string}) {
        const key = modelSearchKey(query);
        const exact = models.filter(function exactMatch(model) {
          return modelSearchKey(model.modelId) === key || modelSearchKey(model.provider+"/"+model.modelId) === key;
        });
        const matches = !key || exact.length ? exact : models.filter(function partialMatch(model) {
          return ("-"+modelSearchKey(model.provider+"/"+model.modelId)+"-").includes("-"+key+"-");
        });
        return {models:matches.slice(0,20),hasMore:matches.length > 20};
      },
      /** 回传限定字段的查询结果，供模型选择引用。 */
      serializeOutput(value: unknown) { return value; },
    }]};
  };
}
