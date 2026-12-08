/** 普通 CLI 的分叉命令、目录与后续发送契约，使用真实内存 Core。 */
import { expect, it, vi } from "vitest";
import { createAgentRuntime, createMemoryPorts } from "@autopilot-agent/core";
import { createCliController } from "../src/controller.js";
import { parseSlashAction } from "../src/slash.js";
import { createCliSessionManager } from "../src/tui/session-manager.js";

it("选择历史回复后进入同一子 ID，下一条消息由子 Controller 执行", async function selectAndContinue() {
  const ports = createMemoryPorts();
  const runtime = createAgentRuntime({
    ports,
    defaultRunConfig: {modelSampler:{async sample(){return {content:"结论",reasoningSummary:"",toolCalls:[],finishReason:"stop"};}}},
  });
  const parent = await runtime.sessions.create({title:"源会话"});
  for (const content of ["早轮","晚轮"]) {
    for await (const _ of runtime.turns.start({sessionId:parent.id,turnId:content,content})) {}
  }
  function controller(sessionId:string) {
    return createCliController({runtime,sessionId,renderer:{format:"jsonl",render:function silent(){return "";}}});
  }
  const manager=createCliSessionManager({runtime,projectId:parent.projectId!,initialSession:parent,
    initialController:controller(parent.id),createController:controller,readEventPage:async function empty(){return {items:[]};}});
  const points=await manager.listForkPoints({sessionId:parent.id,limit:1});
  expect(points.items[0].turnId).toBe("晚轮");
  expect((await runtime.sessions.list()).length).toBe(1);
  await manager.fork(manager.selected(),"早轮","picked");
  const child=manager.selected();
  expect(child.sessionId).not.toBe(parent.id);
  expect(child.title).toBe("Fork：源会话");
  expect(JSON.stringify(child.store.getSnapshot().transcript)).toContain("早轮");
  expect(JSON.stringify(child.store.getSnapshot().transcript)).not.toContain("晚轮");
  await child.controller.dispatch({type:"submit_prompt",content:"子会话问题"});
  expect(await ports.turnStore.list(child.sessionId)).toHaveLength(1);
  expect(await ports.turnStore.list(parent.id)).toHaveLength(2);
  const parsed=parseSlashAction("/fork");
  if(parsed.kind!=="action")throw Error("没有解析到命令");
  const receipt=await controller(parent.id).dispatch(parsed.action);
  expect(receipt.forkReceipt).toMatchObject({sourceSessionId:parent.id,atTurnId:"晚轮"});
  await manager.stop();
});

/** 核对附件列表、选择回执及失败在两种输出模式下的边界。 */
it.each(["text", "jsonl"] as const)("附件命令遵循 %s 输出格式", async function attachmentOutput(format) {
  const runtime = createAgentRuntime({ ports: createMemoryPorts() });
  const session = await runtime.sessions.create({ title: "附件" });
  const image = { id: "img", name: '图"一".png', mimeType: "image/png", relativePath: "img.png",
    sha256: "a".repeat(64), width: 1, height: 1, bytes: 10, gifFirstFrame: false };
  vi.spyOn(runtime.sessions, "listAttachments").mockResolvedValue({ items: [image] });
  const controller = createCliController({ runtime, sessionId: session.id, renderer: { format, render() { return ""; } } });
  const list = await controller.dispatch({ type: "session_attachments" });
  const selected = await controller.dispatch({ type: "session_attachments", id: image.id });
  if (format === "jsonl") {
    expect(list.lines.map(function parse(line) { return JSON.parse(line); })).toEqual([{ attachments: [image] }]);
    expect(selected.lines.map(function parse(line) { return JSON.parse(line); })).toEqual([
      { type: "attachment_selected", id: image.id, name: image.name },
    ]);
  } else {
    expect(list.lines).toEqual([image.id + " " + image.name]);
    expect(selected.lines).toEqual(["已选择 " + image.name]);
  }
  const failed = await controller.dispatch({ type: "session_attachments", id: "unknown" });
  expect(failed).toMatchObject({ kind: "error", exitCode: 2, lines: [], message: "附件不属于当前会话" });
});
