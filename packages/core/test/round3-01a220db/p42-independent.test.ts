/** 第三轮 P42 独立补测，全部使用受控 HTTP 响应或内存采样器。 */
import { afterEach, expect, it, vi } from "vitest";
import * as compactModule from "../../src/internal/kernel/compact";
import { compactMessages, estimateMessageTokens } from "../../src/internal/kernel/compact";
import { createAgentTextMessage as msg, validateAgentMessages, type AgentMessage } from "../../src/internal/types/agent-message";
import { contextOverflowError } from "../../src/runtime/provider/context-overflow";
import { createOpenAiResponsesSampler as responses } from "../../src/runtime/provider/openai-responses-adapter";
import { createOpenAiChatCompletionsSampler as chat } from "../../src/runtime/provider/openai-chat-completions-adapter";
import { createAnthropicMessagesSampler as anthropic } from "../../src/runtime/provider/anthropic-messages-adapter";
import { createAgentRuntime } from "../../src/runtime/public/create-agent-runtime";
import { createMemoryPorts } from "../../src/runtime/adapters/memory";

afterEach(function reset(){ vi.unstubAllGlobals(); });
const openError = {code:"context_length_exceeded", message:"Your input exceeds the context window of this model."};
const anthError = {type:"invalid_request_error", message:"prompt is too long: 8,500 tokens > 8,192 maximum"};
const settings = {baseUrl:"https://fixture.invalid/v1", apiKey:"fixture", sampleOptions:{model:"fixture"}};
const options = {trigger:"manual" as const, targetTokens:8000, preserveRecentTurns:1};
const answer = {content:"完成摘要",toolCalls:[],reasoningSummary:""};

/** 为流错误生成协议对应的 SSE 帧，HTTP 请求绝不出网。 */
function stream(payload:unknown,event?:string){
  return new Response((event?"event: "+event+"\n":"")+"data: "+JSON.stringify(payload)+"\n\n",{headers:{"Content-Type":"text/event-stream"}});
}
it.each([
  {name:"Responses 顶层 SSE", sampler:responses, response:function(){return stream({type:"error",...openError});}},
  {name:"Responses failed 终态", sampler:responses, response:function(){return stream({type:"response.failed",response:{status:"failed",error:openError}});}},
  {name:"Chat SSE", sampler:chat, response:function(){return stream({error:openError});}},
  {name:"Anthropic SSE", sampler:anthropic, response:function(){return stream({type:"error",error:anthError},"error");}},
  {name:"Chat 兼容端点明确的输入 token 计数超限", sampler:chat, response:function(){return Response.json({error:{code:400,status:"INVALID_ARGUMENT",message:"The input token count (8500) exceeds the maximum number of tokens allowed (8192)."}},{status:400});}},
  {name:"Chat 兼容端点结构化上下文大小错误", sampler:chat, response:function(){return Response.json({error:{code:400,type:"exceed_context_size_error",message:"request (8500 tokens) exceeds the available context size (8192 tokens), try increasing it",n_prompt_tokens:8500,n_ctx:8192}},{status:400});}},
])("$name",async function protocol(test){
  vi.stubGlobal("fetch", vi.fn(test.response));
  const sampler=test.sampler(settings);
  const failure=await sampler.sample([msg("user","x")],[],{}).catch(function capture(error){return error;});
  expect(failure,"实际分类 "+failure.code).toMatchObject({
    code:"CONTEXT_OVERFLOW",...(/Anthropic|兼容端点/.test(test.name)?{contextOverflowTokens:308}:{})
  });
});

/** 每轮普通输入后接两个相邻工具批次，每批并行两个结果。 */
function buildHistory(){
  const history:AgentMessage[]=[msg("system","规则")];
  for(let i=0;i<15;i++){
    history.push(msg("user","任务"+i));
    for(let j=0;j<2;j++){
      const ids=[i+"-"+j+"a",i+"-"+j+"b"];
      history.push({role:"assistant",content:ids.map(function call(id){return {type:"tool-call",name:"read",id,input:{}};})});
      for(const id of ids)history.push({role:"user",content:[{type:"tool-result",toolCallId:id,isError:false,content:[{type:"text",text:"甲".repeat(120)}]}]});
    }
  }
  return [...history,msg("user","最新输入")];
}
it.each([true,false])("本地预检先裁、Provider 再拒绝、共享三次上限；可恢复 %s",async function mixed(success){
  const messages=buildHistory(), before=JSON.stringify(messages);
  const lengths:number[]=[];
  const result=compactMessages({...options,messages,contextWindowTokens:Math.floor(estimateMessageTokens(messages)*0.8),sampler:{async sample(input){
    validateAgentMessages(input);
    expect(input[0]).toEqual(messages[0]);
    lengths.push(input.length);
    if(!success || lengths.length<3)throw contextOverflowError(400,{code:"context_length_exceeded"});
    return answer;
  }}});
  if(success)expect((await result).messages.at(-1)).toEqual(messages.at(-1));
  else await expect(result).rejects.toThrow("无法继续裁剪");
  expect(lengths).toHaveLength(3);
  expect(lengths[0]).toBeLessThan(messages.length-1);
  expect(lengths[1]).toBeLessThan(lengths[0]!);
  expect(lengths[2]).toBeLessThan(lengths[1]!);
  expect(JSON.stringify(messages)).toBe(before);
});
it("自动恢复耗尽后保留失败状态与完整原消息",async function durableFailure(){
  const ports=createMemoryPorts(),sessionId="failure";
  await ports.sessionStore.save({id:sessionId,productMode:"work",projectId:"p",workContextVersion:1,status:"idle",persistenceMode:"durable",createdAt:1,updatedAt:1});
  const messages=buildHistory();
  messages.splice(1,0,msg("user","长".repeat(42000)),msg("assistant","收到"));
  let calls=0;
  const entry=vi.spyOn(compactModule,"compactMessages");
  const runtime=createAgentRuntime({ports,defaultRunConfig:{modelRef:{provider:"firstParty",modelId:"fixture"},providerSettings:{primary:{apiProtocol:"anthropic-messages",compactThresholdTokens:50000,maxOutputTokens:512}},compactPolicy:{preserveRecentTurns:1,targetTokens:8000},modelSampler:{async sample(input){
    expect(JSON.stringify(input.at(-1))).toContain("上下文压缩器");
    calls++;throw contextOverflowError(400,{code:"context_length_exceeded"});
  }}}});
  const events=[];
  for await(const event of runtime.turns.start({sessionId,messages}))events.push(event);
  expect(events.filter(function failed(e){return e.type==="turn_failed";})).toHaveLength(1);
  expect(events.some(function success(e){return e.type==="context_compacted";})).toBe(false);
  const saved=await ports.checkpointStore.getLatest(sessionId);
  expect(saved?.status).toBe("failed");
  expect(entry).toHaveBeenCalledTimes(1);
  expect(saved?.messages).toEqual(entry.mock.calls[0]![0].messages);
  entry.mockRestore();
  expect(calls).toBeGreaterThan(0);expect(calls).toBeLessThanOrEqual(4);
});


it("输出参数无效时，提及窗口大小也只能调用一次摘要",async function outputOnly(){
  const messages=buildHistory();
  const fetchMock=vi.fn(function rejectOutput(){
    return Response.json({error:{type:"invalid_request_error",code:"invalid_value",message:"max_output_tokens must be between 1 and 4096. The model's maximum context length is 32768 tokens."}},{status:400});
  });
  vi.stubGlobal("fetch",fetchMock);
  const failure=await compactMessages({...options,messages,sampler:chat(settings)}).catch(function capture(error){return error;});
  expect(failure,"摘要请求数 "+fetchMock.mock.calls.length+"，实际 "+failure.message).toMatchObject({code:"PROVIDER_REQUEST_REJECTED"});
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

