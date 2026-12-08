/** 离线采样器在真实 Web 宿主及 Core 执行链上收集模型输入。 */
import {it,expect} from "vitest";
import os from "node:os";
import path from "node:path";
import {mkdtemp,writeFile} from "node:fs/promises";
import {createAgentRuntime,createMemoryPorts,type ModelSampler} from "@autopilot-agent/core";
import {createNodeSessionImageStore} from "@autopilot-agent/adapters";
import {POST as submit} from "@/app/api/sessions/[id]/messages/route";
import {POST as stop} from "@/app/api/sessions/[id]/cancel/route";
import {GET as history} from "@/app/api/sessions/[id]/route";
import {createWebTurnHost} from "@/lib/workspace-host/web-turn-host";
import {createWebQueuedTurnPreparer} from "@/lib/workspace-host/web-queued-turn";
import {runWithWorkspaceRequestContext} from "@/lib/workspace-host/web-workspace-session";
import type {WebWorkspaceContext} from "@/lib/workspace-host/web-workspace-host";
import {quotePrompt,replyQuoteDisplay} from "@/lib/work-prompt";

/** 同一采样屏障支持引导、排队及手停，所有持久数据都在独立临时目录或内存。 */
async function fixture(){
  const root=await mkdtemp(path.join(os.tmpdir(),"web-work-p3-"));
  const ports=createMemoryPorts(root);
  ports.credentialStore.resolve=async function offline(){return {apiKey:"offline-test-only"};};
  ports.sessionImageStore=createNodeSessionImageStore(root);
  const samples:string[]=[];
  let begin!:()=>void,release!:()=>void;
  const began=new Promise<void>(function ready(ok){begin=ok;});
  const blocked=new Promise<void>(function gate(ok){release=ok;});
  const sampler:ModelSampler={async sample(messages,_tools,options){
    samples.push(JSON.stringify(messages));
    if(samples.length===1){begin();await Promise.race([blocked,new Promise<void>(function cancel(_ok,fail){options?.signal?.addEventListener("abort",function aborted(){fail(new Error("abort"));},{once:true});})]);}
    return {content:"fixture completed",reasoningSummary:"fixture",toolCalls:[],finishReason:"stop"};
  }};
  const skill={skillId:"example",skillRef:"repo:example",qualifiedName:"repo:example",name:"example",description:"fixture",source:"repo",contentHash:"frozen",content:"fixture-skill-body"};
  const runtime=createAgentRuntime({ports,defaultRunConfig:{modelSampler:sampler,modelRef:{provider:"test",modelId:"gpt-6.1-sol"},providerSettings:{routes:{test:{id:"test",baseUrl:"http://127.0.0.1:1",credentialRef:{provider:"test",key:"fixture"},apiProtocol:"openai-responses",compatibilityPreset:"openai",models:[{id:"gpt-6.1-sol"}]}}},workspaceRoot:root,workspaceTrusted:true,skills:{catalog:[skill],async loadSkill(){return skill;}} as never}});
  const session=await runtime.sessions.create({title:"fixture"});
  const compositionRoot={getRuntimePorts(){return ports;},async prepareTurnContext(){},async resolveSelectedSkills(rows:{skillRef:string}[]){return {skills:rows.map(function resolve(r){return {...skill,...r};}),diagnostics:[],pinnedSkills:[]};},createAttachmentInstruction(){},createSelectedSkillsInstruction(rows:unknown[]){if(rows.length)return {role:"system",content:[{type:"text",text:skill.content}]};}} as unknown as WebWorkspaceContext["compositionRoot"];
  const turnHost=createWebTurnHost({ports,runtime,prepareQueuedTurn:createWebQueuedTurnPreparer({runtime,compositionRoot})});
  const ctx={workspaceRoot:root,workspaceId:"fixture",projectId:session.projectId,runtime,compositionRoot,turnHost} as WebWorkspaceContext;
  const params={params:Promise.resolve({id:session.id})};
  /** 经真实处理器提交，只有模型采样和临时目录注册由夹具提供。 */
  async function post(body:object,action=submit){
    const req=new Request("http://localhost/api/workspaces/fixture/sessions/"+session.id+"/messages",{method:"POST",headers:{"content-type":"application/json",origin:"http://localhost"},body:JSON.stringify(body)});
    const res=await runWithWorkspaceRequestContext(ctx,function invoke(){return action(req,params);});
    return {status:res.status,body:await res.json()};
  }
  async function read(){return (await runWithWorkspaceRequestContext(ctx,function get(){return history(new Request("http://localhost"),params);})).json();}
  return {root,samples,began,release,post,read,turnHost,runtime,session,ports};
}
const quoted=quotePrompt("/example ask",[{id:"1",messageId:"reply-1",text:"  中文\n~~~\n尾 "},{id:"2",messageId:"reply-2",text:"second\nline"}]);
const selectedSkills=[{skillRef:"repo:example",mention:{label:"example",start:0}}];

it("手停原图和选文经真实宿主重发，双击只创建一个新轮",async function resend(){
  const f=await fixture();
  const image=await f.ports.sessionImageStore!.put({sessionId:f.session.id,name:"task.png",mimeType:"image/png",bytes:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2X0AAAAASUVORK5CYII=","base64")});
  const first=await f.post({clientMessageId:"direct-first",content:quoted,selectedSkills,attachmentIds:[image.id]});
  expect(first.status,JSON.stringify(first.body)).toBe(202);
  await Promise.race([f.began,f.turnHost.waitSettled(first.body.turnId,3000).then(async function diagnose(done){throw Error("没有进入采样 "+done+" "+JSON.stringify(await f.runtime.sessions.get(f.session.id)));})]);
  expect((await f.post({turnId:first.body.turnId},stop)).status).toBe(200);
  const saved=await f.read();
  expect(saved.messages).toContainEqual(expect.objectContaining({role:"assistant",turnId:first.body.turnId,manualStop:true}));
  const prompt=saved.messages.find(function own(m:{editableAfterStop?:boolean}){return m.editableAfterStop;});
  expect(prompt?.content).toBe(quoted);
  expect((await f.post({operation:"resend",messageId:"foreign",content:"x"})).status).toBe(409);
  const body={operation:"resend",messageId:prompt.id,content:"/example edited"};
  const [a,b]=await Promise.all([f.post(body),f.post(body)]);
  expect(a.status,JSON.stringify(a.body)).toBe(202);expect(b.body.turnId).toBe(a.body.turnId);
  expect(await f.turnHost.waitSettled(a.body.turnId,5000)).toBe(true);
  expect(f.samples.at(-1)).toContain("edited");expect(f.samples.at(-1)).toContain("reply-2");expect(f.samples.at(-1)).toContain("fixture-skill-body");
  const final=await f.read();
  expect(final.messages.filter((m:{role:string})=>m.role==="user")).toHaveLength(2);
  const row=final.messages.find((m:{clientRecordId:string})=>m.clientRecordId==="resend:"+prompt.id);
  expect(row.attachments[0].id).toBe(image.id);
  expect(row.selectedSkills[0].mention).toEqual(selectedSkills[0].mention);
  expect(replyQuoteDisplay(row.content).quotes.map(q=>q.text)).toEqual(["  中文\n~~~\n尾 ","second\nline"]);
  expect((await f.ports.turnStore.get(first.body.turnId))?.status).toBe("interrupted");
},20000);

it("真实引导与排队分别在本轮消费与下一轮呈交原文和 Skill，重复请求只入箱一次",async function running(){
  const f=await fixture();
  const first=await f.post({clientMessageId:"initial-message",content:"初始任务"});
  expect(first.status).toBe(202);await f.began;
  for(const delivery of ["steer","queue"]){
    const body={expectedTurnId:first.body.turnId,clientMessageId:"delivery-"+delivery,delivery,content:quoted,selectedSkills};
    const a=await f.post(body),b=await f.post(body);
    expect(a.status,JSON.stringify(a.body)).toBe(202);expect(b.body.inputId).toBe(a.body.inputId);
  }
  f.release();
  await expect.poll(async function done(){return (await f.ports.turnStore.list(f.session.id)).filter(t=>t.status==="completed").length;},{timeout:8000}).toBe(2);
  expect(f.samples.slice(1).filter(s=>s.includes("reply-2") && s.includes("fixture-skill-body")).length).toBeGreaterThanOrEqual(2);
  const saved=await f.read();
  expect(saved.pendingInputs).toHaveLength(0);
  expect(saved.presentation.items.filter((i:{kind:string;state:string})=>i.kind==="input_notice" && i.state==="consumed").length).toBeGreaterThan(0);
  expect(saved.messages.some((m:{content:string})=>m.content===quoted)).toBe(true);
},20000);

it.each(["steer","queue"])("手停时只授予最近待投递本人消息 %s 重发资格",async function pending(delivery){
  const f=await fixture();
  const first=await f.post({clientMessageId:"first-prompt",content:"first"});
  await f.began;
  const later=await f.post({clientMessageId:"second-input",content:quoted,delivery,expectedTurnId:first.body.turnId,selectedSkills});
  expect(later.status).toBe(202);
  expect((await f.post({turnId:first.body.turnId},stop)).status).toBe(200);
  const rows=(await f.read()).messages.filter((m:{editableAfterStop?:boolean})=>m.editableAfterStop);
  expect(rows.map((m:{id:string})=>m.id)).toEqual(["input:"+later.body.inputId]);
  const result=await f.post({operation:"resend",messageId:rows[0].id,content:"edited"});
  expect(result.status).toBe(202);
  expect(await f.turnHost.waitSettled(result.body.turnId)).toBe(true);
  expect(f.samples.at(-1)).toContain("reply-2");
  expect((await f.runtime.inbox.list({sessionId:f.session.id})).at(-1)?.status).toBe("cancelled");
},12000);

it("文件摘录由提交会话冻结，普通、引导、队列重试及历史各用正确文本",async function frozenFiles(){
  const f=await fixture();
  const content="@README.md 问题",fileMentions=[{start:0,path:"README.md"}];
  const file=path.join(f.root,"README.md");
  await writeFile(file,"first-frozen-marker");
  const first=await f.post({clientMessageId:"file-direct",content,fileMentions});
  expect(first.status,JSON.stringify(first.body)).toBe(202);await f.began;
  expect(f.samples[0]).toContain("first-frozen-marker");
  for(const delivery of ["steer","queue"]){
    await writeFile(file,delivery+"-frozen-marker");
    const body={content,fileMentions,clientMessageId:"file-"+delivery,delivery,expectedTurnId:first.body.turnId};
    const posted=await f.post(body);
    expect(posted.status,JSON.stringify(posted.body)).toBe(202);
    await writeFile(file,"changed-after-submission");
    expect((await f.post(body)).body.inputId).toBe(posted.body.inputId);
  }
  f.release();
  await expect.poll(async function completed(){return (await f.ports.turnStore.list(f.session.id)).filter(t=>t.status==="completed").length;},{timeout:8000}).toBe(2);
  expect(f.samples.slice(1).join(" ")).toContain("steer-frozen-marker");
  expect(f.samples.at(-1)).toContain("queue-frozen-marker");
  expect(f.samples.join(" ")).not.toContain("changed-after-submission");
  const history=await f.read();
  expect(history.messages.filter((m:{role:string})=>m.role==="user").every((m:{content:string})=>m.content===content)).toBe(true);
  expect(history.messages.some((m:{fileMentions?:unknown[]})=>m.fileMentions?.length)).toBe(true);
},20000);

it("文件引用仅接受本会话结构化坐标，手停重发沿用原文而不自动再次读取文件",async function stoppedFile(){
  const f=await fixture(),file=path.join(f.root,"README.md");
  await writeFile(file,"never-read-on-resend");
  const first=await f.post({clientMessageId:"plain-path",content:"@README.md 手动输入"});
  expect(first.status).toBe(202);await f.began;expect(f.samples[0]).not.toContain("never-read-on-resend");
  const bad=await f.post({clientMessageId:"bad-file",content:"@README.md",delivery:"queue",fileMentions:[{path:"README.md",start:2}]});
  expect(bad.status).toBe(400);
  const pending=await f.post({clientMessageId:"valid-file",content:"@README.md",delivery:"queue",fileMentions:[{path:"README.md",start:0}]});
  expect(pending.status).toBe(202);
  await f.post({turnId:first.body.turnId},stop);
  const row=(await f.read()).messages.find((m:{editableAfterStop?:boolean})=>m.editableAfterStop);
  expect(row.content).toBe("@README.md");
  await writeFile(file,"new-file-after-stop");
  const sent=await f.post({operation:"resend",messageId:row.id,content:"@README.md"});
  expect(sent.status).toBe(202);expect(await f.turnHost.waitSettled(sent.body.turnId)).toBe(true);
  expect(f.samples.at(-1)).not.toContain("new-file-after-stop");
},20000);
