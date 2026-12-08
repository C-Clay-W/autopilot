/** DiffSidebar 静态渲染测试：默认展开、ToolCard 复用着色、统计 token、复制按钮语义、截断提示、范围默认值、空态与关闭态。node 环境无 jsdom，点击/焦点/Esc 等交互验收属 Stage 3 实机门禁。 */
import {Children,isValidElement,type ReactNode} from "react";
import {render} from "ink-testing-library";
import {vi} from "vitest";
import {WorkDiffText} from "../../../../../desktop/src/renderer/components/ui/WorkDiffText";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AgentPresentationItem, ToolCallItem } from "@autopilot-agent/presentation";
import DiffSidebar from "@/app/chat/components/DiffSidebar";
import { NoticeProvider } from "@/app/chat/components/Notice";

/** 构造一条携带安全 diff 的已完成 edit_file 工具节点，允许按字段覆盖。 */
function createDiffTool(overrides: Partial<ToolCallItem> = {}): ToolCallItem {
  const callId = overrides.callId ?? "edit-1";
  return {
    id: `tool:${callId}`,
    kind: "tool_call",
    turnId: "turn-1",
    callId,
    toolName: "edit_file",
    profileKey: "edit_file",
    category: "edit",
    state: "completed",
    titleKey: "tool.edit_file",
    target: "agent/Runbook-P14.md",
    diff: { text: "--- a/agent/Runbook-P14.md\n+++ b/agent/Runbook-P14.md\n-old\n+new", added: 1, removed: 1 },
    ...overrides,
  };
}

function renderSidebar(items: AgentPresentationItem[], activeTurnId?: string,lastReplyTurnId?:string): string {
  // useNotice 在 hooks 阶段执行（早于 open 提前返回），渲染必须位于 NoticeProvider 内（与 app/layout.tsx 全局挂载一致）。
  return renderToStaticMarkup(<NoticeProvider><DiffSidebar open onClose={() => undefined} width={400} items={items} activeTurnId={activeTurnId} lastReplyTurnId={lastReplyTurnId} /></NoticeProvider>);
}

describe("DiffSidebar", function diffSidebarSuite() {
  it("open=false 时不渲染任何面板 DOM", function rendersNothingWhenClosed() {
    const markup = renderToStaticMarkup(<NoticeProvider><DiffSidebar open={false} onClose={() => undefined} width={400} items={[createDiffTool()]} /></NoticeProvider>);

    expect(markup).toBe("");
  });

  it("文件行以原生折叠项显示、默认收起，保留路径复制及单一批量开关",function controls(){
    const markup=renderSidebar([createDiffTool()]);
    expect(markup).toContain("<details");
    expect(markup).not.toContain("<details open");
    expect(markup).toContain('aria-label="复制路径 agent/Runbook-P14.md"');
    expect(markup).toContain("全部展开");
    expect(markup).not.toContain("全部收起");
    expect(markup).toContain('aria-label="Diff 范围"');
  });
  it("实际正文按每个区块标示新旧行号，并保留缺失快照的摘要",function numberedPatch(){
    const diffText="@@ -7,1 +8,1 @@\n-old\n+new\n@@ -20,1 +35,1 @@\n-other\n+later\n已保存的摘要";
    const markup=renderToStaticMarkup(<WorkDiffText numbered file={{filePath:"a.ts",diffText,added:2,removed:2}}/>);
    expect(markup).toMatch(/>7<\/span>-old/);expect(markup).toMatch(/>8<\/span>\+new/);
    expect(markup).toMatch(/>20<\/span>-other/);expect(markup).toMatch(/>35<\/span>\+later/);
    expect(markup).toContain("已保存的摘要");expect(markup).toContain("text-success");expect(markup).toContain("text-error");
  });
  it("手工从工作区进入默认 Branch，并提供 index、工作树和历史入口",function scopes(){
    const markup=renderToStaticMarkup(<DiffSidebar open url="/session/changes" width={400} onClose={function close(){}} items={[]}/>);
    expect(markup).toMatch(/<option selected="">Branch<\/option>/);expect(markup).toContain("Unstaged");expect(markup).toContain("Uncommitted");expect(markup).toContain("Last Turn");
  });
  it("默认范围为本轮：显示最近含 diff 的 Turn，历史 Turn 文件不出现", function defaultsToLatestDiffTurn() {
    const items: AgentPresentationItem[] = [
      createDiffTool({ callId: "edit-t1", turnId: "turn-1", target: "agent/Design.md" }),
      createDiffTool({ callId: "edit-t2", turnId: "turn-2", target: "agent/API-Design.md" }),
    ];
    const markup = renderSidebar(items);

    expect(markup).toContain("本轮");
    expect(markup).toContain("agent/API-Design.md");
    expect(markup).not.toContain("agent/Design.md");
  });

  it("前面和中间无 Diff 时菜单和全部标题仍为第 2、4 轮；旧历史仅显示回合身份",async function actualTurnNumbers(){
    const ids=["create-only","edit-two","no-change","edit-four"];
    const starts=Object.fromEntries(ids.map(function entry(id,i){return [id,new Date(1000+i).toISOString()];}));
    const items=ids.map(function tool(turnId,i){return createDiffTool({turnId,callId:turnId,target:turnId+".ts",diff:i%2?{text:"+edit"}:undefined});});
    let tree:ReactNode;
    function Capture(){tree=DiffSidebar({open:true,onClose:function close(){},width:400,items,turnStartedAt:starts});return null;}
    function collect(node:ReactNode,tag:string):any[]{
      if(!isValidElement<any>(node))return [];
      return [...(node.type===tag?[node.props]:[]),...Children.toArray((node.props as {children?:ReactNode}).children).flatMap(function walk(child){return collect(child,tag);})];
    }
    vi.stubGlobal("window",{addEventListener(){},removeEventListener(){}});
    const app=render(<NoticeProvider><Capture/></NoticeProvider>);
    try{
      const names=["第 2 轮 · edit-two","第 4 轮 · edit-fou"];
      expect(collect(tree,"option").slice(2).map(function label(p){return p.children;})).toEqual(names);
      collect(tree,"select")[0].onChange({target:{value:"all"}});
      await vi.waitFor(function all(){expect(collect(tree,"h3").map(function label(p){return p.children;})).toEqual(names);});
      collect(tree,"select")[0].onChange({target:{value:ids[1]}});
      await vi.waitFor(function one(){expect(collect(tree,"h3").map(function label(p){return p.children;})).toEqual(names.slice(0,1));});
      expect(renderSidebar(items)).toContain("回合 edit-two");
    }finally{app.unmount();vi.unstubAllGlobals();}
  });

  it("空闲空串打开最后真实回复的补丁；无历史时保留空态",function idleLastReply(){
    const items=[createDiffTool({turnId:"last",target:"sample.js"}),createDiffTool({turnId:"old",target:"turns.txt"})];
    const markup=renderSidebar(items,"","last");
    expect(markup).toContain("sample.js");expect(markup).not.toContain("turns.txt");
    expect(renderSidebar([],"")).toContain("暂无文件编辑记录");
  });

  it("空闲 Last Turn 通过会话 URL 加载最后回复的快照",async function fetchLastReply(){
    const target={turn:"turn"},items:AgentPresentationItem[]=[];
    const read=vi.fn(async function snapshot(_url:string){return Response.json({files:[{filePath:"sample.js",diffText:"+new",added:1,removed:0}]});});
    vi.stubGlobal("fetch",read);
    // 先恢复 Last Turn 再打开，仅观察所选轮请求。
    function Capture({open}:{open:boolean}){
      DiffSidebar({open,onClose:function close(){},url:"/fixture/session/changes",target,width:400,items,activeTurnId:"",lastReplyTurnId:"last"});
      return null;
    }
    const app=render(<Capture open={false}/>);
    try{
      await new Promise(function commit(done){setTimeout(done,30);});
      app.rerender(<Capture open/>);
      await vi.waitFor(function requested(){expect(read.mock.calls.map(function url(args){return args[0];})).toEqual(["/fixture/session/changes?turn=last"]);});
    }finally{app.unmount();vi.unstubAllGlobals();}
  });

  it("在途 activeTurnId 优先作为本轮范围", function prefersActiveTurnIdForScope() {
    const items: AgentPresentationItem[] = [
      createDiffTool({ callId: "edit-t1", turnId: "turn-1", target: "agent/Design.md" }),
      createDiffTool({ callId: "edit-t2", turnId: "turn-2", target: "agent/API-Design.md" }),
    ];
    const markup = renderSidebar(items, "turn-1","turn-2");

    expect(markup).toContain("agent/Design.md");
    expect(markup).not.toContain("agent/API-Design.md");
  });

  it("无安全 diff 事实时渲染空态且不显示一键展开收起", function rendersEmptyStateWithoutDiff() {
    const markup = renderSidebar([]);

    expect(markup).toContain("暂无文件编辑记录");
    expect(markup).not.toContain("全部展开");
    expect(markup).not.toContain("全部收起");
    expect(markup).not.toContain("复制文件路径");
  });
});
