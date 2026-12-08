/** 在一次性状态根调用生产 Web 路由和独立 Desktop worker，验证两个方向及旧快照。 */
import {fork} from "node:child_process";
import {randomUUID} from "node:crypto";
import {mkdir,mkdtemp,realpath,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {build} from "esbuild";
import {expect,it,vi} from "vitest";
import {createAgentRuntime,createMemoryPorts,type AgentEvent,type ModelSampler} from "@autopilot-agent/core";
import {createNodeRuntimePorts,createNodeTrustPolicy,resolveNodeStateRoot} from "@autopilot-agent/adapters";
import {POST as forkRoute} from "@/app/api/workspaces/[workspaceId]/sessions/[sessionId]/fork/route";
import {POST as submit} from "@/app/api/sessions/[id]/messages/route";
import {POST as cancel} from "@/app/api/sessions/[id]/cancel/route";
import {GET as history} from "@/app/api/sessions/[id]/route";
import {createWebTurnHost} from "@/lib/workspace-host/web-turn-host";
import {runWithWorkspaceRequestContext} from "@/lib/workspace-host/web-workspace-session";
import type {WebWorkspaceContext} from "@/lib/workspace-host/web-workspace-host";
import {withWebForkEdits,type WebForkWithEdits} from "@/lib/runtime-host/web-fork-edits";
import type {WorkLine} from "../../../../desktop/src/shared/work/work-history-types";
type WorkView={messages:WorkLine[]};

const host=vi.hoisted(function fixture(){return {ctx:undefined as WebWorkspaceContext|undefined};});
vi.mock("@/lib/workspace-host/workspace-session-route",function bind(){return {async runWorkspaceSessionRoute(params,run){return run(host.ctx,(await params).sessionId);}};});

it("Web 建 Desktop 读、Desktop 建 Web 读、旧分叉再分叉与删父续聊",async function crossHost(){
  const isolated=await realpath(await mkdtemp(path.join(tmpdir(),"ap-work-p7-")));
  const root=path.join(isolated,"project"),local=path.join(isolated,"local");
  await mkdir(root);await mkdir(local);
  vi.stubEnv("USERPROFILE",isolated);
  await mkdir(path.join(isolated,".autopilot"));
  await writeFile(path.join(isolated,".autopilot/settings.json"),JSON.stringify({model:"test/gpt-6.1-sol",providerRoutes:{test:{id:"test",apiProtocol:"openai-responses",baseUrl:"http://127.0.0.1:1",credentialRef:{provider:"test",key:"fixture"},models:[{id:"gpt-6.1-sol"}]}}}));
  const evidence=path.resolve("../../.agent-tests/work-test/web-work-p7-execution/r002");
  await mkdir(evidence,{recursive:true});
  const stateRoot=resolveNodeStateRoot({workspaceRoot:root,globalStateRoot:path.join(local,"autopilot-agent")});
  const trust=createNodeTrustPolicy({stateRoot});
  await trust.grantTrust(root);
  const ports=withWebForkEdits(createNodeRuntimePorts({stateRoot,workspaceRoot:root,productMode:"work"}));
  let seen:string[][]=[],calls=0,ask=false;
  let offset=0,resumeSegment=false;
  const originalTimestamp=ports.clock.timestamp.bind(ports.clock);
  ports.clock.timestamp=function timestamp(){return new Date(Date.parse(originalTimestamp())+offset).toISOString();};
  const questions=[{id:"color",header:"颜色",question:"选择红色或蓝色",options:[{label:"红色",description:"红"},{label:"蓝色",description:"蓝"}]}];
  const sampler:ModelSampler={async sample(messages){
    const prompts=messages.filter(function user(m){return m.role==="user";}).flatMap(function text(m){return m.content.flatMap(function plain(b){return b.type==="text"?[b.text]:[];});});
    seen.push(prompts);
    if(ask){ask=false;offset+=8000;resumeSegment=true;return {content:"",reasoningSummary:"",finishReason:"tool_calls",toolCalls:[{id:"ask-"+calls++,name:"ask_user_question",input:{questions}}]};}
    if(resumeSegment){offset+=13000;resumeSegment=false;}
    if(!calls++)return {content:"先查看两份资料",reasoningSummary:"核对资料",finishReason:"tool_calls",toolCalls:["one","two"].map(function read(id){return {id,name:"read_file",input:{path:id+".txt"}};})};
    return {content:"答复 "+prompts.at(-1),reasoningSummary:"",finishReason:"stop",toolCalls:[]};
  }};
  ports.credentialStore.resolve=async function offline(){return {apiKey:"fixture"};};
  const modelRef={provider:"test",modelId:"gpt-6.1-sol"};
  const runtime=createAgentRuntime({ports,enableUserQuestions:true,defaultRunConfig:{workspaceRoot:root,workspaceTrusted:true,modelRef,modelSampler:sampler,
    providerSettings:{routes:{test:{id:"test",baseUrl:"http://127.0.0.1:1",credentialRef:{provider:"test",key:"fixture"},apiProtocol:"openai-responses",compatibilityPreset:"openai",models:[{id:modelRef.modelId}]}}}}});
  const project=await runtime.projects.create({name:"隔离项目",workspaceRoot:root});
  const parent=await runtime.sessions.create({productMode:"work",projectId:project.id,title:"第七批夹具"});
  const turnHost=createWebTurnHost({runtime,ports});
  const compositionRoot={getRuntimePorts(){return ports;},async prepareTurnContext(){},async resolveSelectedSkills(){return {skills:[],diagnostics:[],pinnedSkills:[]};},createAttachmentInstruction(){},createSelectedSkillsInstruction(){}};
  const ctx={workspaceRoot:root,workspaceId:"fixture",projectId:project.id,runtime,turnHost,compositionRoot} as unknown as WebWorkspaceContext;
  host.ctx=ctx;
  /** 消费正常 Work 宿主投影与发送处理器，采样器固定。 */
  async function web(id:string,content?:string,expected="completed"){
    const params={params:Promise.resolve({id})};
    const result=await runWithWorkspaceRequestContext(ctx,function request(){
      return content?submit(new Request("http://localhost/api/messages",{method:"POST",headers:{origin:"http://localhost","Content-Type":"application/json"},body:JSON.stringify({content,clientMessageId:randomUUID()})}),params):history(new Request("http://localhost/api/sessions/"+id),params);
    });
    const data=await result.json();expect(result.status,JSON.stringify(data)).toBe(content?202:200);
    if(content){expect(await turnHost.waitSettled(data.turnId,5000)).toBe(true);expect((await ports.turnStore.get(data.turnId))?.status).toBe(expected);}
    return data;
  }
  /** Web 分叉按钮的同源 POST 进入 Core 原子事务。 */
  async function webFork(sessionId:string,atTurnId:string){
    const response=await forkRoute(new Request("http://localhost/api/fork",{method:"POST",headers:{origin:"http://localhost","Content-Type":"application/json"},body:JSON.stringify({atTurnId,requestId:randomUUID()})}),{params:Promise.resolve({workspaceId:"fixture",sessionId})});
    expect(response.status).toBe(200);return (await response.json()).sessionId as string;
  }
  await writeFile(path.join(root,"one.txt"),"ONE");await writeFile(path.join(root,"two.txt"),"TWO");
  const workerBundle=path.join(evidence,"worker.cjs");
  await build({entryPoints:[path.resolve("../desktop/src/worker/work-session-worker.ts")],bundle:true,platform:"node",packages:"external",outfile:workerBundle});
  const worker=fork(workerBundle,[root,"ordered-inputs"],{execArgv:[],env:{...process.env,LOCALAPPDATA:local,APPDATA:local,USERPROFILE:isolated},silent:true});
  let stderr="";worker.stderr?.on("data",function collect(chunk){stderr+=chunk;});
  /** 从私有 IPC 使用 Desktop 正常 open、forkSession 操作，不启动 Electron。 */
  function desktop<T>(command:Record<string,unknown>):Promise<T>{
    const id=randomUUID();
    return new Promise(function reply(resolve,reject){
      const timer=setTimeout(function timeout(){finish();reject(Error("Desktop IPC timeout "+stderr.slice(-1200)));},10000);
      function finish(){clearTimeout(timer);worker.off("message",onMessage);worker.off("exit",onExit);}
      function onExit(code:number|null){finish();reject(Error("Desktop worker exit "+code+" "+stderr.slice(-1200)));}
      function onMessage(msg:{id?:string;value:T;error?:string}){if(msg.id!==id)return;finish();if(msg.error)reject(Error(msg.error));else resolve(msg.value);}
      worker.on("message",onMessage);worker.once("exit",onExit);worker.send({id,command:{workspaceId:"fixture",...command}});
    });
  }
  try{
    const a=(await web(parent.id,"A")).turnId;
    const image=await ports.sessionImageStore!.put({sessionId:parent.id,name:"A.png",mimeType:"image/png",bytes:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2X0AAAAASUVORK5CYII=","base64")});
    const saved=await runtime.sessions.get(parent.id);
    const prompt=saved!.presentation!.messages.find(m=>m.role==="user" && m.content==="A")!;
    prompt.attachments=[{id:image.id,name:image.name,mimeType:image.mimeType,relativePath:image.relativePath}];
    await runtime.sessions.save(saved!);
    const mutation=await ports.fileMutationStore.prepare({sessionId:parent.id,turnId:a,toolCallId:"fixture-patch",path:"frozen.txt",operation:"create",before:null,after:Buffer.from("A-original\n"),createdAt:Date.now()});
    await ports.fileMutationStore.save({...mutation,status:"applied"});
    ask=true;
    const b=(await web(parent.id,"B","waiting_user_input")).turnId;
    const pending=(await ports.checkpointStore.getLatest(parent.id))!.pendingUserQuestion!;
    offset+=44000;
    await runtime.questions.submit({sessionId:parent.id,turnId:b,requestId:pending.requestId,answers:[{id:"color",selected:["蓝色"]}]});
    for await(const _ of runtime.turns.continue({sessionId:parent.id,turnId:b,requestId:pending.requestId})){}
    expect((await ports.turnStore.get(b))?.status).toBe("completed");
    const parentWeb=await web(parent.id);
    const parentDesktop=await desktop<WorkView>({op:"open",sessionId:parent.id});
    const duration=parentWeb.presentation.items.find(i=>i.kind==="turn_summary" && i.turnId===b).durationMs;
    const events=(await ports.transcriptStore.getEvents(parent.id)).filter(e=>e.turnId===b);
    const wall=Date.parse(events.at(-1)!.timestamp)-Date.parse(events[0].timestamp);
    expect(duration).toBeGreaterThanOrEqual(21000);
    expect(wall-duration).toBeGreaterThanOrEqual(43000);
    const desktopMs=parentDesktop.messages.find(m=>m.turnId===b && m.role==="assistant")!.durationMs;
    expect(desktopMs).toBe(duration);
    await web(parent.id,"C");
    const webChild=await webFork(parent.id,b);
    const fromWeb=await desktop<WorkView>({op:"open",sessionId:webChild});
    const desktopChild=await desktop<{sessionId:string}>({op:"forkSession",sessionId:parent.id,turnId:b,requestId:randomUUID()});
    const fromDesktop=await web(desktopChild.sessionId);
    const rows=fromDesktop.messages.filter(function inherited(m){return m.inherited;});
    expect(fromWeb.messages.map(m=>m.content)).toEqual(rows.map(m=>m.content));
    expect(rows.filter(m=>m.role==="user").map(m=>m.content)).toEqual(["A","B"]);
    expect(fromWeb.messages[0].images?.[0].id).toBe(image.id);
    expect(rows[0].attachments?.[0].id).toBe(image.id);
    const webChildMs=fromWeb.messages.filter(m=>m.role==="assistant").at(-1)!.durationMs;
    const desktopChildMs=rows.filter(m=>m.role==="assistant").at(-1)!.frozenReply.durationMs;
    expect(webChildMs).toBe(duration);expect(desktopChildMs).toBe(duration);
    await writeFile(path.join(evidence,"four-clocks.json"),JSON.stringify({wall,webParent:duration,desktopParent:desktopMs,webToDesktop:webChildMs,desktopToWeb:desktopChildMs},null,2));
    const first=fromWeb.messages.find(m=>m.role==="assistant")!;
    const reply=rows.find(m=>m.role==="assistant")!;
    expect(first.process?.filter(s=>s.tool).map(s=>s.tool?.callId)).toEqual(["one","two"]);
    expect(reply.frozenReply.process.filter(s=>s.tool).map(s=>s.tool.callId)).toEqual(["one","two"]);
    expect(first.terminal && first.diff?.[0].filePath).toBe("frozen.txt");
    const stored=await ports.sessionForkStore!.read(webChild) as WebForkWithEdits;
    expect(stored.desktopHistory?.[first.id!]?.diff?.[0].filePath).toBe("frozen.txt");
    expect(first.frozenPatch?.[0].diffText).toContain("+A-original");
    expect(reply.frozenEdits[0].diffText).toContain("+A-original");
    expect(first.durationMs).toBe(reply.frozenReply.durationMs);
    expect(reply.turnId).toBeUndefined();
    const legacy=await webFork(parent.id,b);
    const old=await ports.sessionForkStore!.read(legacy) as WebForkWithEdits;
    const oldFrozen=old.desktopHistory!;
    for(const entry of Object.values(oldFrozen)){delete entry.durationBasis;entry.durationMs=65154;}
    await ports.sessionForkStore!.write(legacy,old);
    const beforeOldRead=await ports.sessionForkStore!.read(legacy);
    expect((await web(legacy)).messages.filter(m=>m.role==="assistant").at(-1)!.frozenReply.durationMs).toBeUndefined();
    expect((await desktop<WorkView>({op:"open",sessionId:legacy})).messages.filter(m=>m.role==="assistant").at(-1)!.durationMs).toBeUndefined();
    expect(await ports.sessionForkStore!.read(legacy)).toEqual(beforeOldRead);
    delete old.desktopHistory;delete old.webEdits;
    await ports.sessionForkStore!.write(legacy,old);
    const legacyWeb=await web(legacy);
    const legacyDesktop=await desktop<WorkView>({op:"open",sessionId:legacy});
    expect(legacyDesktop.messages.map(m=>m.content)).toEqual(legacyWeb.messages.map(m=>m.content));
    const oldReply=legacyWeb.messages.find(m=>m.role==="assistant");
    expect(oldReply.frozenReply.durationMs).toBeUndefined();
    const nested=await webFork(legacy,oldReply.forkTurnId);
    expect((await desktop<WorkView>({op:"open",sessionId:nested})).messages.filter(m=>m.role==="user").map(m=>m.content)).toEqual(["A"]);
    await runtime.sessions.delete(parent.id);
    for(const child of [desktopChild.sessionId,webChild])expect((await ports.sessionImageStore!.read({sessionId:child,id:image.id})).image.sha256).toBe(image.sha256);
    expect((await web(desktopChild.sessionId)).messages).toEqual(fromDesktop.messages);
    expect((await desktop<WorkView>({op:"open",sessionId:webChild})).messages).toEqual(fromWeb.messages);
    await web(webChild,"D");expect(seen.at(-1)?.join("\n")).toContain("B");expect(seen.at(-1)).not.toContain("C");
    expect((await web(webChild)).messages.at(-1)?.inherited).not.toBe(true);
    const stopped=await runtime.sessions.create({productMode:"work",projectId:project.id,title:"手停压缩"});
    ask=true;
    const t=(await web(stopped.id,"S","waiting_user_input")).turnId;
    const params={params:Promise.resolve({id:stopped.id})};
    function post(path:string,body:object){return new Request("http://localhost/api/"+path,{method:"POST",headers:{origin:"http://localhost","Content-Type":"application/json"},body:JSON.stringify(body)});}
    expect((await runWithWorkspaceRequestContext(ctx,function stop(){return cancel(post("cancel",{turnId:t}),params);})).status).toBe(200);
    const before=await ports.checkpointStore.getLatest(stopped.id),turns=await ports.turnStore.list(stopped.id),eventCount=(await ports.transcriptStore.getEvents(stopped.id)).length,samples=seen.length;
    expect(before?.status).toBe("interrupted");
    const compression=await runWithWorkspaceRequestContext(ctx,function compact(){return submit(post("messages",{operation:"compact",turnId:t}),params);});
    const feedback=await compression.json();
    expect(compression.status).toBe(409);expect(feedback).toMatchObject({code:"WORK_COMPACT_PENDING_TOOL",error:expect.stringContaining("继续原回合")});
    expect(await ports.checkpointStore.getLatest(stopped.id)).toEqual(before);
    expect(await ports.turnStore.list(stopped.id)).toEqual(turns);
    expect((await ports.transcriptStore.getEvents(stopped.id)).length).toBe(eventCount);
    expect(seen.length).toBe(samples);
    const resumed=[];
    for await(const event of runtime.turns.continue({sessionId:stopped.id,turnId:t}))resumed.push(event);
    expect(resumed.find(e=>e.type==="question_required")).toMatchObject({turnId:t,requestId:before!.pendingUserQuestion!.requestId,callId:before!.pendingUserQuestion!.callId,questions});
    await writeFile(path.join(evidence,"compact-stopped-question.json"),JSON.stringify({status:compression.status,feedback,checkpointUnchanged:true,newTurns:0,newEvents:0,newSamples:0,reissuedOriginalQuestion:true},null,2));
    await writeFile(path.join(evidence,"samples.json"),JSON.stringify({webToDesktop:fromWeb.messages,desktopToWeb:rows,legacy:legacyWeb.messages},null,2));
  }finally{
    if(worker.connected){try{await desktop({op:"shutdown"});}finally{worker.disconnect();}}
    await runtime.shutdown?.();vi.unstubAllEnvs();
    if(path.dirname(isolated)===await realpath(tmpdir()) && path.basename(isolated).startsWith("ap-work-p7-"))await rm(isolated,{recursive:true,force:true,maxRetries:3});
  }
},45000);

/** 捕获手停以前的已回答状态，不用模型或重新审批来重建问答。 */
it("手停和两题的选项及补充仅来自该轮持久记录",async function answeredStop(){
  const ports=withWebForkEdits(createMemoryPorts());
  const runtime=createAgentRuntime({ports});
  const project=await runtime.projects.create({name:"手停",workspaceRoot:await ports.workspaceAdapter.resolveWorkspaceRoot()});
  const session=await runtime.sessions.create({productMode:"work",projectId:project.id});
  const id=session.id,turnId="halted",requestId="answered";
  const questions=["首题","次题"].map(function title(question,i){return {id:"q"+i,header:"选择",question,options:[{label:"甲",description:"第一项"},{label:"乙",description:"第二项"}]};});
  const ids={sessionId:id,turnId,requestId};
  const start=Date.parse("2026-01-01T00:00:00Z");
  const checkpoint={turnId,status:"interrupted" as const,stepCount:1,messages:[] as [],completedCallIds:[] as []};
  await ports.turnStore.save({id:turnId,sessionId:id,status:"interrupted",startedAt:start,completedAt:start+3200,schemaVersion:2,frozenRunConfig:{}});
  const events:AgentEvent[]=[
    {type:"question_required",requestId,turnId,stepId:"step",callId:"ask",questions},
    {type:"question_answered",requestId,turnId,answerSummary:{questionCount:2,selectedLabels:["甲","乙"],hasCustom:true}},
    {type:"turn_interrupted",turnId,checkpoint}];
  for(const [i,event] of events.entries())await ports.transcriptStore.append(id,{sessionId:id,turnId,seq:i+1,timestamp:new Date(start+1000*i+1200).toISOString(),event});
  await ports.userQuestionStore.saveRequest({...ids,request:{requestId,questions},createdAt:new Date(start).toISOString()});
  await ports.userQuestionStore.saveAnswer({...ids,answer:{answers:[{id:"q0",selected:["甲"],custom:"第一题补充"},{id:"q1",selected:["乙"]}]},answeredAt:new Date(start+2000).toISOString()});
  session.presentation={messages:[Object.assign({id:"marker",role:"assistant" as const,content:"任务已停止",createdAt:start+3200},{clientRecordId:"manual-stop:"+turnId+":3"})]};
  await runtime.sessions.save(session);
  const source={id:"source-answer",turnId,role:"assistant" as const,content:"阶段结果",createdAt:start+3200};
  const child={...source,id:"child-answer",turnId:"child-halted"};
  const fork:WebForkWithEdits={version:1,sourceSessionId:id,sourceTurnId:turnId,atTurnId:child.turnId,title:"手停样本",history:[child],anchors:[],assets:[]};
  await ports.sessionForkStore!.write("fixture-child",fork,[source]);
  const frozen=(await ports.sessionForkStore!.read("fixture-child") as WebForkWithEdits).desktopHistory![child.id];
  expect(frozen).toMatchObject({terminal:true,status:"本轮已停止",stopSource:"manual",process:[{answerRequest:{labels:["甲；第一题补充","乙"]}}]});
  expect(frozen.durationMs).toBeUndefined();
  await writeFile(path.resolve("../../.agent-tests/work-test/web-work-p7-execution/r002/answered-stop.json"),JSON.stringify(frozen,null,2));
});
