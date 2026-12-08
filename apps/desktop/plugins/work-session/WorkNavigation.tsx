// Work 左栏在同一插件树内维护项目开合和分页，所有操作绑定项目与会话 ID。
import RunningRing from "../../../web/app/chat/components/RunningRing";
import { useEffect,useRef,useState } from "react";
import { ChevronRight, CircleHelp, Folder, FolderOpen, Hand, MoreHorizontal, Pin, Plus } from "lucide-react";
import { Button } from "../../src/renderer/components/ui/button";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "../../src/renderer/components/ui/dropdown-menu";
import type { WorkChat,WorkFolder,WorkSessionBridge,WorkTurnIndicator } from "../../src/shared/work/work-session-contract";

interface Props {
  host:WorkSessionBridge; folders:WorkFolder[]; folder:string; session:string; title?:string; revision:number; compact:boolean;busy:boolean;
  act(task:()=>Promise<unknown>):void;select(folder:string,session?:string):void;create(projectId?:string):Promise<void>;refreshFolders():Promise<void>;deleted(folder:string,chat?:string):void;report(e:unknown):void;
}
/** 从本机读取项目导航偏好，旧数据按空集合处理。 */
function readPins(key:string):string[]{try{const value=JSON.parse(localStorage.getItem(key)??"[]");return Array.isArray(value)?value.filter(function id(v){return typeof v==="string";}):[];}catch{return [];}}
/** 用相同图形和读屏标签呈现两种当前待处理事实。 */
function Attention({approvals,answers}:{approvals:number;answers:number}){
  return <>{approvals>0 && <span title="待审批" aria-label={`待审批 ${approvals}`} className="inline-flex items-center text-warning"><Hand size={14}/>{approvals}</span>}
    {answers>0 && <span title="待回答" aria-label={`待回答 ${answers}`} className="inline-flex items-center text-error"><CircleHelp size={14}/>{answers}</span>}</>;
}
/** 终态沿用 Web 的绿点、红点和读屏文案，活动与审批优先。 */
function TurnIndicator({running,indicator}:{running:boolean;indicator?:WorkTurnIndicator}){
  const phase=indicator?.phase;
  const label=running?"执行中":indicator?.unread?(phase==="success"?"已完成，未查看":"执行失败，未查看"):
    phase==="failure"?"执行失败":phase==="limit_reached"?"需要继续":phase==="interrupted"?"已中断或取消":"空闲";
  return <span className="ml-1 flex size-4 shrink-0 items-center justify-center" role="status" aria-label={label} title={label}>
    {running?<RunningRing/>:indicator?.unread?<span aria-hidden="true" className={"size-2.5 rounded-full "+(phase==="success"?"bg-success":"bg-error")}/>:
      phase==="failure"?<span aria-hidden="true" className="text-xs font-bold text-error">×</span>:
      (phase==="interrupted" || phase==="limit_reached") && <span aria-hidden="true" className="text-xs font-bold text-accent">!</span>}
  </span>;
}
/** 项目独立读取自己的会话，折起时保持父级的会话和草稿。 */
function Project({project,open,toggle,...props}:Props & {project:WorkFolder;open:boolean;toggle():void}){
  const id=project.workspaceId,key="autopilot.work.pins."+id;
  const [rows,setRows]=useState<WorkChat[]>([]),[count,setCount]=useState(5);
  const [pins,setPins]=useState(function initial(){return readPins(key);});
  const [menuChat,setMenuChat]=useState<string>();
  const [edit,setEdit]=useState<{id:string;title:string}>();
  const [failed,setFailed]=useState(false),[attempt,retry]=useState(0);
  const selected=props.folder===id?props.session:"";
  const approvals=project.awaitingApproval??[], answers=project.awaitingAnswer??[];
  const selectedButton=useRef<HTMLButtonElement>(null);
  const running=project.runningSessions??[];
  const indicators=project.turnIndicators??[];
  const attention=[...new Set([...approvals,...answers,...running])];
  const pending=JSON.stringify([...new Set([...attention,...indicators.filter(function unread(m){return m.unread;}).map(function session(m){return m.sessionId;})])]);
  /** 切换或离开项目后丢弃旧列表。 */
  function load(){if(!open)return;let active=true;
    void props.host.request({op:"chats",workspaceId:id}).then(function loaded(items){if(active){setRows(items);setFailed(false);}},function failed(e){if(active)setFailed(true);});
    return function leave(){active=false;};}
  useEffect(load,[props.host,id,open,props.revision,props.title,pending,attempt]);
  /** 更新视图成功前先保存本地偏好。 */
  function pin(chat:string){try{const next=readPins(key);const updated=pins.includes(chat)?next.filter(function other(v){return v!==chat;}):Array.from(new Set([...next,chat]));
    localStorage.setItem(key,JSON.stringify(updated));setPins(updated);}catch(e){props.report(e);}}
  /** 历史入口恢复正文，点同一会话保留草稿。 */
  function enter(chat:string){props.select(id,chat);window.dispatchEvent(new Event("work-resume"));}
  /** 保留 Web 返回的更新时间顺序，只有显式图钉改变分组。分页与定位不参与排序。 */
  const pendingIds=JSON.parse(pending) as string[];
  const placeholders=pendingIds.filter(function missing(sessionId){return !rows.some(function same(row){return row.id===sessionId;});}).reverse().map(function placeholder(sessionId){return {id:sessionId,title:running.includes(sessionId)?"运行中会话":"待处理会话"};});
  const merged=[...placeholders,...rows];
  const ordered=[...merged.filter(function pinned(row){return pins.includes(row.id);}),...merged.filter(function ordinary(row){return !pins.includes(row.id);})];
  const auto=Math.max(0,...ordered.slice(0,50).map(function locate(c,i){return c.id===selected || pendingIds.includes(c.id)?i+1:0;}));
  const limit=Math.max(count,5*Math.ceil(auto/5));
  /** 定位曾经展开的页保留到用户显式收起，点击另一可见行不会折掉历史。 */
  function keepPage(){if(limit>count)setCount(limit);}
  useEffect(keepPage,[limit,count]);
  const visible=ordered.filter(function shown(row,index){return index<limit || row.id===selected || pendingIds.includes(row.id);});
  /** 只在选中身份或目标行首次出现时恢复位置。 */
  function reveal(){if(open)selectedButton.current?.scrollIntoView({block:"nearest"});}
  useEffect(reveal,[selected,open,visible.some(function found(c){return c.id===selected;})]);
  return <section><div className="group/project flex h-8 items-center gap-1 rounded-md px-1 hover:bg-hover focus-within:bg-hover">
    <button className={"flex h-full min-w-0 flex-1 items-center gap-2 rounded px-1 text-left focus-visible:outline-accent "+(props.folder===id?"font-semibold text-ink":"text-muted")} aria-expanded={open} onClick={toggle}>
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center"><span className="group-hover/project:invisible group-focus-within/project:invisible">{open?<FolderOpen size={15}/>:<Folder size={15}/>}</span>
        <ChevronRight aria-hidden="true" size={14} className={"invisible absolute group-hover/project:visible group-focus-within/project:visible "+(open?"rotate-90":"")}/></span>
      <span className="truncate" title={project.displayName}>{project.displayName}</span></button>
    {!open && attention.length>0 && <button aria-label="定位待处理会话" onClick={function locate(){toggle();enter(attention[0]);}}><Attention approvals={approvals.length} answers={answers.length}/></button>}
    <Button size="icon" variant="ghost" disabled={props.busy} aria-label={"在 "+project.displayName+" 中新建会话"} title="新建会话" className="size-6 opacity-0 group-hover/project:opacity-100 group-focus-within/project:opacity-100" onClick={function create(){props.act(function inProject(){return props.create(id);});}}><Plus/></Button>
    <DropdownMenu><DropdownMenuTrigger asChild><Button size="icon" variant="ghost" aria-label={"项目菜单 "+project.displayName} className="size-6 opacity-0 group-hover/project:opacity-100 group-focus-within/project:opacity-100 data-[state=open]:opacity-100"><MoreHorizontal/></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end"><DropdownMenuItem disabled={props.busy} className="text-error" onSelect={function remove(){props.act(async function confirm(){if(await props.host.request({op:"remove",workspaceId:id})){props.deleted(id);await props.refreshFolders();}});}}>删除工作区</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div>
    {open && <div className="ml-3 space-y-0.5 border-l border-border pl-2">{failed && <button onClick={function again(){retry(function next(n){return n+1;});}}>会话列表读取失败 · 重试</button>}{visible.map(function row(chat){
      const current=selected===chat.id,title=chat.title;
      const indicator=indicators.find(function same(t){return t.sessionId===chat.id;});
      const actions=<><DropdownMenuItem onSelect={function rename(){setEdit({id:chat.id,title});}}>重命名</DropdownMenuItem><DropdownMenuItem onSelect={function togglePin(){pin(chat.id);}}>{pins.includes(chat.id)?"取消置顶":"置顶"}</DropdownMenuItem><DropdownMenuItem className="text-error" disabled={props.busy} onSelect={function removeChat(){props.act(async function confirm(){if(await props.host.request({op:"deleteChat",workspaceId:id,sessionId:chat.id})){props.deleted(id,chat.id);if(pins.includes(chat.id))pin(chat.id);}});}}>删除会话</DropdownMenuItem></>;
      return <DropdownMenu key={chat.id} modal={false} open={menuChat===chat.id} onOpenChange={function change(open){setMenuChat(function update(current){return open?chat.id:current===chat.id?undefined:current;});}}><div
        onContextMenuCapture={function context(event){event.preventDefault();event.stopPropagation();setMenuChat(chat.id);}}
        onKeyDown={function keyboard(event){if(event.key==="ContextMenu" || event.shiftKey && event.key==="F10"){event.preventDefault();setMenuChat(chat.id);}}}
        className={"group relative flex h-8 items-center gap-1 rounded-md pl-2 pr-1 "+(current?"bg-selected":"hover:bg-hover focus-within:bg-hover")}>
        {edit?.id===chat.id ? <form className="min-w-0 flex-1" onSubmit={function submit(e){e.preventDefault();const title=edit.title.trim();if(!title || title.length>200)return;props.act(async function rename(){await props.host.request({op:"rename",workspaceId:id,sessionId:chat.id,title});setEdit(undefined);});}}>
          <input aria-label="会话名称" autoFocus required maxLength={200} className="w-full bg-bg" value={edit.title} onChange={function change(e){setEdit({...edit,title:e.target.value});}} onKeyDown={function cancel(e){if(e.key==="Escape")setEdit(undefined);}}/></form>
          : <button ref={current?selectedButton:undefined} disabled={props.busy} className="h-8 min-w-0 flex-1 truncate text-left" aria-current={current?"page":undefined} title={title} onClick={function openChat(){enter(chat.id);}}>{title}</button>}
        <DropdownMenuTrigger asChild><Button size="icon" variant="ghost" aria-label={"会话菜单 "+title} className="size-6 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100"><MoreHorizontal/></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={function focusName(e){if(edit?.id===chat.id)e.preventDefault();}}>{actions}</DropdownMenuContent>
        <button aria-label={pins.includes(chat.id)?"取消置顶":"置顶"} aria-pressed={pins.includes(chat.id)} className={pins.includes(chat.id)?"text-accent":"opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"} onClick={function toggle(){pin(chat.id);}}><Pin size={14}/></button>
        {approvals.includes(chat.id) || answers.includes(chat.id) ? <Attention approvals={Number(approvals.includes(chat.id))} answers={Number(answers.includes(chat.id))}/> : <TurnIndicator running={running.includes(chat.id)} indicator={indicator}/>}
      </div></DropdownMenu>;
    })}{ordered.length>visible.length && <button className="h-8 px-2 text-xs text-muted hover:text-ink" onClick={function more(){setCount(limit+5);}}>展开其余 {ordered.length-visible.length} 个会话</button>}{count>5 && <button onClick={function less(){setCount(5);}}>收起</button>}</div>}
  </section>;
}
/** 新建入口与滚动历史分开；收窄时仍可定位待处理会话。 */
export function WorkNavigation(props:Props){
  const [expanded,setExpanded]=useState<string[]>([]);
  /** 显式切换会话时展开对应项目。 */
  function reveal(){if(props.folder)setExpanded(function include(ids){return ids.includes(props.folder)?ids:[...ids,props.folder];});}
  useEffect(reveal,[props.folder,props.session]);
  function toggle(id:string){setExpanded(function change(ids){return ids.includes(id)?ids.filter(function other(k){return k!==id;}):[...ids,id];});}
  /** 菜单与侧栏复用相同忙碌态与信任确认入口。 */
  function add(){props.act(async function add(){const f=await props.host.request({op:"pick"});if(f){await props.refreshFolders();setExpanded(function include(ids){return [...new Set([...ids,f.workspaceId])];});if(!props.folder)props.select(f.workspaceId);}});}
  function observeMenu(){
    function create(){if(!props.busy)props.act(props.create);}
    function pick(){if(!props.busy)add();}
    window.addEventListener("work-menu-create",create);window.addEventListener("work-menu-add",pick);
    return function leave(){window.removeEventListener("work-menu-create",create);window.removeEventListener("work-menu-add",pick);};
  }
  useEffect(observeMenu,[props]);
  return <nav aria-label="Work 项目与会话" className="flex h-full min-h-0 flex-col gap-2 pt-3 text-ink">
    <button disabled={props.busy} className={"flex shrink-0 items-center rounded-md bg-selected "+(props.compact?"h-10 w-full justify-center":"gap-2 p-2")} aria-label="新建会话" onClick={function create(){props.act(props.create);}}><Plus size={16}/>{!props.compact && "新建会话"}</button>
    {props.compact ? props.folders.filter(function pending(f){return f.awaitingApproval?.length || f.awaitingAnswer?.length;}).map(function alert(f){return <button key={f.workspaceId} title={f.displayName} onClick={function locate(){window.dispatchEvent(new Event("work-expand"));setExpanded(function expand(ids){return [...new Set([...ids,f.workspaceId])];});props.select(f.workspaceId,(f.awaitingApproval?.[0]??f.awaitingAnswer?.[0])!);window.dispatchEvent(new Event("work-resume"));}}><Attention approvals={f.awaitingApproval?.length??0} answers={f.awaitingAnswer?.length??0}/></button>;}) : <>
    <div className="flex items-center justify-between px-2 text-muted">项目<button aria-label="添加项目" disabled={props.busy} onClick={add}><Plus size={15}/></button></div>
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{props.folders.map(function project(f){return <Project key={f.workspaceId} project={f} open={expanded.includes(f.workspaceId)} toggle={function click(){toggle(f.workspaceId);}} {...props}/>;})}</div></>}
  </nav>;
}
