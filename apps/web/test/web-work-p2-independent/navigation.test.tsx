/** 第二批独立验收，用隔离项目和真实 Sidebar 验证分页、图钉及待处理定位。 */
import { Children, createElement, isValidElement, type ReactNode } from "react";
import {render} from "ink-testing-library";
import {it,vi,expect,beforeEach,afterEach} from "vitest";
import Sidebar from "@/app/chat/Sidebar";

const f=vi.hoisted(function fixture(){
  return {projects:["p","q"].map(function project(id){return {workspaceId:id,displayName:id,available:true,trustStatus:"trusted"};}),
    rows:[] as any[], groups:[] as any[], observeThreadGroup:vi.fn(), nav:vi.fn(), params:""};
});
vi.mock("next/navigation",function nav(){return {useSearchParams(){return new URLSearchParams(f.params);}};});
vi.mock("@/app/chat/session-task-context",function context(){return {useSessionTaskList(){return f.rows;},useSessionTaskContext(){return {workspaces:f.projects,observeThreadGroup:f.observeThreadGroup};}};});
vi.mock("@/app/chat/hooks/useThreadGroups",function groups(){return {useThreadGroups(){return {groups:f.groups,membershipByThread:new Map()};}};});
vi.mock("@/app/chat/components/Notice",function notice(){return {useNotice(){return {error:vi.fn()};}};});
/** 收集组件当前返回的真实控件与回调。 */
function mount(compact=false){
  let elements:any[]=[];
  function collect(node:ReactNode){
    if(!isValidElement<any>(node))return;
    elements.push(node.props);
    Children.forEach(node.props.children,collect);
  }
  function Probe(){elements=[];collect(Sidebar({compact}));return null;}
  const view=render(createElement(Probe));
  return {rows(){return elements.filter(function row(p){return p.item;});},
    find(match:(p:any)=>boolean){return elements.find(match);},unmount:view.unmount};
}
beforeEach(function reset(){
  f.params="mode=work&workspaceId=p&sessionId=s1&view=settings";
  f.rows=[];f.groups=[];f.nav.mockReset();
  for(const project of f.projects) for(let i=1;i<=12;i++){
    const id="s"+i;
    f.rows.push({id,workspaceId:project.workspaceId,key:project.workspaceId+":"+id,phase:"idle",session:{id,title:id,updatedAt:13-i}});
  }
  const pins=new Map<string,string>();
  vi.stubGlobal("localStorage",{getItem(k:string){return pins.get(k);},setItem(k:string,v:string){pins.set(k,v);}});
  vi.stubGlobal("window",{dispatchEvent:vi.fn(),history:{pushState:f.nav}});
});
afterEach(function restore(){vi.unstubAllGlobals();});
it("12 条分页 5/10/12/5，同名同 ID 的两个项目各自保留图钉",async function pages(){
  const s=mount();
  function more(){return s.find(function button(p){return Array.isArray(p.children)&&p.children[0]==="展开其余 ";});}
  try{
    await vi.waitFor(function ready(){expect(s.rows()).toHaveLength(5);});
    expect(more().children[1]).toBe(7);more().onClick();
    await vi.waitFor(function ten(){expect(s.rows()).toHaveLength(10);});
    expect(more().children[1]).toBe(2);more().onClick();
    await vi.waitFor(function twelve(){expect(s.rows()).toHaveLength(12);});
    s.find(function less(p){return p.children==="收起";}).onClick();
    await vi.waitFor(function five(){expect(s.rows()).toHaveLength(5);});
    s.rows()[3].onPin();
    await vi.waitFor(function pinned(){expect(s.rows()[0].item.id).toBe("s4");});
    expect(localStorage.getItem("autopilot.work.pins.q")).toBeUndefined();
    s.rows()[0].onPin();
    await vi.waitFor(function unpinned(){expect(s.rows()[0].item.id).toBe("s1");});
    expect(f.nav).not.toHaveBeenCalled();
  }finally{s.unmount();}
});
it.each(["waiting_approval","waiting_user_input"])("设置页下的折叠项目及窄栏可定位 %s，子会话可见且不抢选中",async function locate(phase){
  f.rows[10].phase=phase;
  f.groups=[{members:[{threadId:"child",parentThreadId:"s1",createdAt:Date.now()+10000,title:"child"}]}];
  const expected=phase==="waiting_approval"?"✋1":"？1";
  const s=mount();
  try{
    await vi.waitFor(function ready(){expect(s.rows().some(function child(row){return row.item.id==="child";})).toBe(true);});
    expect(f.nav).not.toHaveBeenCalled();
    s.find(function expanded(p){return p["aria-expanded"]===true;}).onClick();
    await vi.waitFor(function folded(){expect(s.find(function pending(p){return p["aria-label"]==="定位待处理会话";})?.children).toContain(expected);});
    s.find(function pending(p){return p["aria-label"]==="定位待处理会话";}).onClick();
    expect(f.nav.mock.lastCall?.[2]).toBe("/chat?mode=work&workspaceId=p&sessionId=s11");
  }finally{s.unmount();}
  const compact=mount(true);
  try{
    const alert=compact.find(function pending(p){return p["aria-label"]==="定位待处理会话 p";});
    expect(alert.children).toContain(expected);alert.onClick();
    expect(f.nav.mock.lastCall?.[2]).toBe("/chat?mode=work&workspaceId=p&sessionId=s11");
  }finally{compact.unmount();}
});
