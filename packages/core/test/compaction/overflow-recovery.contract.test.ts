/** 摘要超窗裁剪的分组、重试、只读现场重放和持久化契约。 */
import { expect, it, onTestFinished, vi } from "vitest";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createNodeCheckpointStore } from "../../../adapters/src/node/stores/node-checkpoint-store";
import { compactMessages, estimateMessageTokens } from "../../src/internal/kernel/compact";
import { createAgentTextMessage as msg, validateAgentMessages, type AgentMessage } from "../../src/internal/types/agent-message";
import { createAnthropicMessagesSampler } from "../../src/runtime/provider/anthropic-messages-adapter";
import { createOpenAiChatCompletionsSampler } from "../../src/runtime/provider/openai-chat-completions-adapter";
import { createOpenAiResponsesSampler } from "../../src/runtime/provider/openai-responses-adapter";
import { contextOverflowError } from "../../src/runtime/provider/context-overflow";
import { createMemoryPorts } from "../../src/runtime/adapters/memory";
import { createAgentRuntime } from "../../src/runtime/public/create-agent-runtime";
import { getUsageAnchorRequestSignature, type AgentCheckpoint } from "../../src/internal/agent-runtime";
import type { ModelSampler } from "../../src/internal/kernel/model-sampler";

/** 带并行工具结果的完整往返；每次重试均验证配对。 */
function history(count:number):AgentMessage[]{
  const messages:AgentMessage[]=[msg("system","rules")];
  for(let i=0;i<count;i++){
    const ids=["a"+i,"b"+i];
    messages.push(msg("user","task "+i),{role:"assistant",content:ids.map(function call(id){return {type:"tool-call",id,name:"tool",input:{}};})});
    for(const id of ids)messages.push({role:"user",content:[{type:"tool-result",toolCallId:id,isError:false,content:[{type:"text",text:"result"}]}]});
  }
  return [...messages,msg("user","latest")];
}
const answer={content:"摘要",toolCalls:[],reasoningSummary:""};
const options={trigger:"manual" as const,preserveRecentTurns:1,targetTokens:8_000};

it.each([createAnthropicMessagesSampler,createOpenAiResponsesSampler,createOpenAiChatCompletionsSampler])("适配器仅将明确的输入超窗响应转成带缺口的结构化错误",async function adapter(createSampler){
  const sampler=createSampler({baseUrl:"https://fixture.invalid/v1",apiKey:"fixture",sampleOptions:{model:"fixture"}});
  const request=vi.fn();
  vi.stubGlobal("fetch",request);
  try{
    for(const [message,code] of [["prompt is too long: 1010 tokens > 1000 maximum","CONTEXT_OVERFLOW"],["unsupported parameter","PROVIDER_REQUEST_REJECTED"]]){
      request.mockResolvedValueOnce(new Response(JSON.stringify({type:"error",error:{type:"invalid_request_error",message}}),{status:400,headers:{"Content-Type":"application/json"}}));
      await expect(sampler.sample([msg("user","fixture")],[],{})).rejects.toMatchObject({code,...(code==="CONTEXT_OVERFLOW"?{contextOverflowTokens:10}:{})});
    }
  }finally{vi.unstubAllGlobals();}
});

it.each([
  {code:400, message:"The input token count (8500) exceeds the maximum number of tokens allowed (8192)."},
  {code:400, type:"exceed_context_size_error", n_prompt_tokens:8500, n_ctx:8192},
])("兼容端点的 308 token 缺口驱动实际裁剪",async function recoverGap(error){
  const messages=history(20);
  const failure=contextOverflowError(400,{error});
  expect(failure?.contextOverflowTokens).toBe(308);
  let removed=0,cut=1;
  while(removed<308){removed+=estimateMessageTokens(messages.slice(cut,cut+4));cut+=4;}
  let calls=0;
  const result=await compactMessages({...options,messages,sampler:{async sample(input){
    if(++calls===1)throw failure;
    expect(input.slice(0,-1)).toEqual([messages[0],...messages.slice(cut)]);
    return answer;
  }}});
  expect(result.outcome).toBe("changed");expect(calls).toBe(2);
});

it("窗口大小说明本身不把参数校验错误变成输入超窗",function outputRange(){
  expect(contextOverflowError(400,{error:{code:"invalid_value",message:"max_output_tokens must be between 1 and 4096. The model's maximum context length is 32768 tokens."}})).toBeUndefined();
});

it.each([true,false])("供应商超窗按缺口或组数裁剪，保留系统、工具配对及最近输入（有数字 %s）",async function recover(numeric){
  const messages=history(9);
  const sizes:number[]=[];
  const overflow=contextOverflowError(400,{message:numeric?"prompt is too long: 1501 tokens > 1500 maximum":"prompt is too long"});
  const result=await compactMessages({...options,messages,sampler:{async sample(input){
    validateAgentMessages(input);sizes.push(input.length);
    expect(input[0]).toEqual(messages[0]);expect(input.at(-2)).toEqual(messages.at(-1));
    if(sizes.length===1)throw overflow;
    return answer;
  }}});
  expect(sizes[0]!-sizes[1]!).toBe(numeric?4:8);
  expect(result.messages.at(-1)).toEqual(messages.at(-1));
});

it("取消、普通错误、没有可裁组、连续三次重试后均退出并保留输入",async function failures(){
  for(const reason of ["abort","provider","last","cap"]){
    const controller=new AbortController();
    const messages=history(reason==="last"?0:20);
    if(reason==="last")messages.splice(1,0,msg("user","old"),msg("assistant","old"));
    const original=JSON.stringify(messages);
    let calls=0;
    const sampler:ModelSampler={async sample(){calls++;
      if(reason==="abort")controller.abort();
      if(reason==="provider")throw new Error("rate limit");
      throw contextOverflowError(400,{code:"context_length_exceeded"});
    }};
    await expect(compactMessages({...options,messages,sampler,signal:controller.signal})).rejects.toThrow(reason==="provider"?"rate limit":reason==="abort"?/abort/i:"无法继续裁剪");
    expect(calls).toBe(reason==="cap"?4:reason==="last"?2:1);
    expect(JSON.stringify(messages)).toBe(original);
  }
  expect(contextOverflowError(400,{message:"invalid max_tokens output limit"})).toBeUndefined();
  expect(contextOverflowError(400,{code:"context_length_exceeded",param:"max_output_tokens"})).toBeUndefined();
  expect(contextOverflowError(429,{message:"too many input tokens"})).toBeUndefined();
});

it("自动摘要取消按中断落盘，不进入正常采样或替换旧历史",async function cancelAuto(){
  const ports=createMemoryPorts();
  const sessionId="abort-auto";
  await ports.sessionStore.save({id:sessionId,productMode:"work",projectId:"project",workContextVersion:1,status:"idle",persistenceMode:"durable",createdAt:1,updatedAt:1});
  const signal=new AbortController();
  const runtime=createAgentRuntime({ports,defaultRunConfig:{
    modelRef:{provider:"firstParty",modelId:"fixture"},
    providerSettings:{primary:{apiProtocol:"anthropic-messages",compactThresholdTokens:50000,maxOutputTokens:512}},
    compactPolicy:{preserveRecentTurns:1,targetTokens:10000},
    modelSampler:{async sample(input){
      expect(JSON.stringify(input.at(-1))).toContain("上下文压缩器");
      signal.abort();
      throw contextOverflowError(400,{message:"prompt is too long"});
    }},
  }});
  const history=[msg("user","旧".repeat(43000)),msg("assistant","完成"),msg("user","继续")];
  const types=[];
  for await(const event of runtime.turns.start({sessionId,messages:history,signal:signal.signal}))types.push(event.type);
  expect(types).toContain("turn_interrupted");expect(types).not.toContain("turn_failed");
  const saved=await ports.checkpointStore.getLatest(sessionId);
  expect(saved?.messages).toEqual(expect.arrayContaining(history));
  expect(saved?.status).toBe("interrupted");
});

/** 只读分块倒查最后两轮完整检查点，原始 JSONL 不作写入。 */
async function readReplay(path:string){
  const file=await open(path,"r");
  try{
    let position=(await file.stat()).size;
    let remainder=Buffer.alloc(0);
    let failed:AgentCheckpoint|undefined;
    while(position>0){
      const bytes=Math.min(position,2**20);position-=bytes;
      const block=Buffer.alloc(bytes);await file.read(block,0,bytes,position);
      const joined=Buffer.concat([block,remainder]);
      let end=joined.length;
      for(let i=joined.lastIndexOf(10);i>=0;i=i>0?joined.lastIndexOf(10,i-1):-1){
        if(end>i+1){
          const r=JSON.parse(joined.toString("utf8",i+1,end)) as AgentCheckpoint;
          if(r.turnId==="6c2ef1c1-204e-49a4-ab75-d374e6cb42e9" && r.status==="failed")failed=r;
          if(failed && r.turnId==="6cfa6217-b639-4d9b-b9cf-50de082cb406" && r.status==="completed")return {failed,previous:r};
        }
        end=i;
      }
      remainder=joined.subarray(0,end);
    }
    throw new Error("缺少目标检查点");
  }finally{await file.close();}
}

it.skipIf(!process.env.AP_P42_REPLAY)("只读现场：旧锚点失效，自动压缩成功后继续并持久化；手动共用同一路径",async function replay(){
  const source=process.env.AP_P42_REPLAY!;
  const before=await stat(source);
  const {previous,failed}=await readReplay(source);
  const messages=failed.messages!;
  const latestUser=[...messages].reverse().find(function user(m){return m.role==="user" && m.content[0]?.type==="text";})!;
  expect(messages.length).toBe(1532);
  expect(estimateMessageTokens(messages.slice(0,1472))).toBe(1161781);
  const anchor=previous.usageAnchor!;
  const frozenOptions={model:"gpt-6.1-terra",reasoningEffort:"medium" as const,maxTokens:128000};
  expect(anchor.usage.contextTokens+128000).toBeLessThan(840000);
  expect(getUsageAnchorRequestSignature(messages.slice(0,anchor.messageCount),frozenOptions)).not.toBe(anchor.requestSignature);
  const tempParent=resolve(tmpdir());
  const stateRoot=await mkdtemp(join(tempParent,"ap-p42-"));
  onTestFinished(async function cleanup(){if(dirname(stateRoot)===tempParent)await rm(stateRoot,{recursive:true,force:true});});
  const ports={...createMemoryPorts(),checkpointStore:createNodeCheckpointStore({stateRoot})};
  ports.credentialStore.resolve=async function fixture(){return {apiKey:"fixture"};};
  const sessionId="replay";
  await ports.sessionStore.save({id:sessionId,productMode:"work",projectId:"project",workContextVersion:1,status:"idle",persistenceMode:"durable",createdAt:1,updatedAt:1});
  await ports.turnStore.save({sessionId,id:previous.turnId,status:"completed",startedAt:1,frozenRunConfig:{workContextVersion:1,capabilityCeiling:{productMode:"work"}}});
  await ports.checkpointStore.save(sessionId,previous);
  let summaries=0,answers=0;
  const sampler:ModelSampler={async sample(input){
    if(JSON.stringify(input.at(-1)).includes("上下文压缩器")){
      summaries++;
      expect(input.length).toBeLessThan(1473);
      validateAgentMessages(input);
      return answer;
    }
    expect(input.some(function summarized(m){return JSON.stringify(m).includes("已压缩历史摘要");})).toBe(true);
    expect(input.some(function recent(m){return JSON.stringify(m.content)===JSON.stringify(latestUser.content);})).toBe(true);answers++;
    return {content:"执行第一步",toolCalls:[],reasoningSummary:""};
  }};
  const runtime=createAgentRuntime({ports,defaultRunConfig:{modelSampler:sampler,modelRef:{provider:"replay",modelId:"gpt-6.1-terra"},reasoningProfile:{effort:"medium"},providerSettings:{routes:{replay:{id:"replay",compatibilityPreset:"openai",apiProtocol:"openai-responses",baseUrl:"https://replay.invalid/v1",credentialRef:{provider:"replay",key:"REPLAY"},models:[{id:"gpt-6.1-terra"}]}}},compactPolicy:{targetTokens:70400,preserveRecentTurns:4}}});
  const events=[];
  for await(const event of runtime.turns.start({sessionId,turnId:"continued",messages:[latestUser]})){events.push(event.type);if(event.type==="turn_failed")events.push(event.errorCode??"unknown");}
  expect(events,events.join(",")).toContain("context_compacted");expect(events,events.join(",")+"; samples "+summaries+"/"+answers).toContain("turn_completed");
  expect(answers).toBe(1);expect(summaries).toBe(1);
  expect((await ports.checkpointStore.getLatest(sessionId))?.messages?.length).toBeLessThan(1532);
  // 在隔离状态根恢复长检查点，通过公开手动入口验证写回和用量刷新。
  await ports.checkpointStore.save(sessionId,{...failed,turnId:"continued"});
  await expect(runtime.turns.compact({sessionId,turnId:"continued",trigger:"manual",sampler:{async sample(){throw new Error("unavailable");}}})).rejects.toThrow("unavailable");
  expect(JSON.stringify((await ports.checkpointStore.getLatest(sessionId))?.messages)===JSON.stringify(messages)).toBe(true);
  const compacted=await runtime.turns.compact({sessionId,turnId:"continued",trigger:"manual",sampler});
  expect(compacted.outcome).toBe("changed");
  expect(compacted.contextUsage?.measurement).toBe("estimated");
  expect((await ports.checkpointStore.getLatest(sessionId))?.messages).toEqual(compacted.messages);
  expect(compacted.messages).toContainEqual(latestUser);
  expect(compacted.postTokens).toBeLessThan(compacted.preTokens);
  const reopened=createAgentRuntime({ports:{...ports,checkpointStore:createNodeCheckpointStore({stateRoot})},defaultRunConfig:{modelSampler:sampler}});
  const continued=[];
  for await(const e of reopened.turns.start({sessionId,content:"继续"}))continued.push(e.type);
  expect(continued).toContain("turn_completed");expect(answers).toBe(2);
  const after=await stat(source);expect([after.size,after.mtimeMs]).toEqual([before.size,before.mtimeMs]);
},120000);
