/** 侧栏复用会话状态与操作：Chat 列表无工作区分组，Work 按已信任工作区展示。 */
"use client";

import { ChevronDown, ChevronRight, CircleHelp, Folder, FolderOpen, Hand, Link2, MoreHorizontal, PanelLeft, Pencil, Pin, PinOff, Plus, Settings, Trash2 } from "lucide-react";
import { type MouseEvent, useRef, useEffect, useState } from "react";
import {createPortal} from "react-dom";
import Popconfirm from "./components/Popconfirm";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useSessionTaskContext, useSessionTaskList, type WorkspaceSummary } from "./session-task-context";
import SessionStatusIndicator from "./components/SessionStatusIndicator";
import { CHAT_SCOPE, settingsUrl, conversationUrl, sessionApiUrl, readConversationTarget } from "./conversation-target";
import { useNotice } from "./components/Notice";
import { createAndOpenWork,navigateChat,selectConversation } from "./chat-navigation";
import { useThreadGroups, type ThreadMembershipSummary } from "./hooks/useThreadGroups";
import { orderSessionsByParent, resolveSessionDepth } from "./sidebar-session-order";

/** 侧栏行数据；与 manager 列表项同形，不复制任何 Session 事实。 */
type SidebarSessionItem = ReturnType<typeof useSessionTaskList>[number];

/** 渲染一个会话行，并让删除、复制链接与状态槽保持固定顺序。 */
function SessionRow({ pinned,onPin,onRename,item, currentWorkspaceId, currentSessionId, membership, onNavigate, onDelete, onCopyLink }: {
  pinned?:boolean;
  onPin?():void;
  onRename?(title:string):Promise<boolean>;
  item: SidebarSessionItem;
  currentWorkspaceId: string;
  currentSessionId: string;
  /** 协作归属；非协作会话为 undefined，不渲染父子标记与链接按钮。 */
  membership?: ThreadMembershipSummary;
  /** 兼容平级调用签名；普通会话不按来源缩进。 */
  depth?: number;
  onNavigate?: () => void;
  onDelete(workspaceId: string, sessionId: string): void;
  onCopyLink(workspaceId: string, sessionId: string): void;
}) {
  const session = item.session;
  const [menu,setMenu]=useState(false);
  const [editing,setEditing]=useState<string|null>(null);
  const [saving,setSaving]=useState(false);
  const row=useRef<HTMLDivElement>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  const selected=item.workspaceId===currentWorkspaceId && session.id===currentSessionId;
  const work=Boolean(onPin);
  const time = <span className={work ? "w-10 shrink-0 text-right text-xs tabular-nums opacity-60" : "ml-2 shrink-0 text-xs opacity-60"}>{formatTime(session.updatedAt)}</span>;
  const menuItem = "flex items-center gap-2 rounded px-2 py-1.5 text-left outline-none hover:bg-hover focus:bg-hover";
  /** 菜单关闭后归还键盘焦点，点击其他行只收起本行菜单。 */
  function closeMenu(){setMenu(false);trigger.current?.focus();}
  function watchMenu(){
    if(!menu)return;
    row.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    function outside(event:PointerEvent){if(!row.current?.contains(event.target as Node))setMenu(false);}
    document.addEventListener("pointerdown",outside);
    return function leave(){document.removeEventListener("pointerdown",outside);};
  }
  useEffect(watchMenu,[menu]);
  function reveal(){if(selected)row.current?.scrollIntoView?.({block:"nearest"});}
  useEffect(reveal,[selected]);
  /** 空名称不写盘；请求失败保留原位输入。 */
  async function submit(event:React.FormEvent){
    event.preventDefault();
    const title=editing?.trim();
    if(!title || saving || !onRename)return;
    setSaving(true);
    try{if(await onRename(title))setEditing(null);}finally{setSaving(false);}
  }

  /** 将会话时间转为侧栏的紧凑本地时间。 */
  function formatTime(ts: number): string {
    const date = new Date(ts);
    const now = new Date();
    if (date.toDateString() === now.toDateString()) {
      return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    }
    return date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
  }

  /** 选择目标会话，只改变 URL 可见实例，不影响其余 Session 的 SSE。 */
  function handleSelectSession(): void {
    selectConversation(item.workspaceId, session.id);
    onNavigate?.();
  }

  /** 阻止删除点击触发行导航。 */
  function handleDeleteSession(event: MouseEvent<HTMLButtonElement>): void {
    event.stopPropagation();
    onDelete(item.workspaceId, session.id);
  }

  /** 阻止复制链接点击触发行导航。 */
  function handleCopySessionLink(event: MouseEvent<HTMLButtonElement>): void {
    event.stopPropagation();
    onCopyLink(item.workspaceId, session.id);
  }

  return (
    <div
      ref={row}
      onContextMenu={function context(event){if(onPin){event.preventDefault();setMenu(true);}}}
      onKeyDown={function keyboard(event){
        if(!onPin)return;
        if((event.shiftKey && event.key==="F10") || event.key==="ContextMenu"){event.preventDefault();setMenu(true);}
        if(menu && ["ArrowDown","ArrowUp","Home","End"].includes(event.key)){
          event.preventDefault();
          const choices=Array.from(row.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')??[]);
          const index=choices.indexOf(document.activeElement as HTMLButtonElement);
          const next=event.key==="Home"?0:event.key==="End"?choices.length-1:(index+(event.key==="ArrowDown"?1:-1)+choices.length)%choices.length;
          choices[next]?.focus();
        }
        if(event.key==="Escape"){if(menu)closeMenu();if(!saving)setEditing(null);}
      }}
      className={`group relative flex items-center px-3 py-2 text-sm cursor-pointer transition-colors ${work ? "gap-1 rounded-md" : ""} ${
        currentWorkspaceId === item.workspaceId && currentSessionId === session.id
          ? (work ? "bg-selected text-ink" : "bg-ink text-ink-on-dark")
          : (work ? "text-ink hover:bg-hover" : "text-ink hover:bg-ink hover:text-ink-on-dark")
      }`}
    >
      {editing!==null?<form className="min-w-0 flex-1" onSubmit={submit}><input autoFocus required maxLength={200} disabled={saving} aria-label="会话名称" className="w-full bg-bg text-ink" value={editing} onChange={function edit(e){setEditing(e.target.value);}}/></form>:
      <button type="button" onClick={handleSelectSession} className="min-w-0 flex-1 truncate text-left focus-visible:outline-2 focus-visible:outline-accent" title={membership?.parentThreadId ? `来自其他会话创建 · ${session.title}` : session.title}>
        {session.title}
      </button>}
      {onPin && <>
        <button ref={trigger} aria-haspopup="menu" aria-expanded={menu} aria-label={"会话菜单 "+session.title} className="grid size-6 shrink-0 place-items-center rounded hover:bg-hover" onClick={function show(){setMenu(!menu);}}><MoreHorizontal size={16} aria-hidden="true" /></button>
        <button aria-label={pinned?"取消置顶":"置顶"} aria-pressed={!!pinned} className={"grid size-5 shrink-0 place-items-center rounded "+(pinned ? "text-accent" : "opacity-0 focus-visible:opacity-100 group-hover:opacity-100")} onClick={onPin}><Pin size={14} aria-hidden="true" /></button>
        {menu && <div role="menu" className="absolute right-2 top-full z-20 grid w-36 rounded-md border border-ink/20 bg-card p-1 text-sm text-ink shadow-md">
          <button type="button" role="menuitem" className={menuItem} onClick={function rename(){setMenu(false);setEditing(session.title);}}><Pencil size={14} aria-hidden="true" />重命名</button>
          <button type="button" role="menuitem" className={menuItem} onClick={function pin(){closeMenu();onPin();}}>{pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}{pinned?"取消置顶":"置顶"}</button>
          <button type="button" role="menuitem" className={menuItem+" text-error"} onClick={function remove(){closeMenu();onDelete(item.workspaceId,session.id);}}><Trash2 size={14} aria-hidden="true" />删除会话</button>
        </div>}
      </>}
      {!work && time}
      {membership && (
        <button
          type="button"
          onClick={handleCopySessionLink}
          className="ml-1 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-xs hover:text-accent shrink-0"
          title="复制会话链接"
          aria-label={`复制${session.title}的链接`}
        >
          <Link2 size={14} aria-hidden="true" />
        </button>
      )}
      {!work && <button
        onClick={handleDeleteSession}
        className="ml-1 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-xs hover:text-accent shrink-0"
        title="删除"
        aria-label={`删除${session.title}`}
      >
        ✕
      </button>}
      <SessionStatusIndicator phase={item.phase} terminalNotice={item.terminalNotice} isCurrent={currentWorkspaceId === item.workspaceId && currentSessionId === session.id} />
      {work && time}
    </div>
  );
}

/** 使用当前产品的列表与新建入口，删除失败按服务端安全文案提示。 */
export default function Sidebar({ onNavigate,compact=false,onExpand }: { onNavigate?: () => void;compact?:boolean;onExpand?():void }) {
  const searchParams = useSearchParams() ?? new URLSearchParams();
  const target = readConversationTarget(searchParams);
  const currentSessionId = target.sessionId;
  const currentWorkspaceId = target.scope;
  const isChat = target.productMode === "chat";
  const notice = useNotice();
  const { setWorkspacePickerOpen,loading, workspaces, refreshSessions, removeSession, removeWorkspace, observeThreadGroup, threadGroupRevision, threadDirectoryRevisions, threadEventsState } = useSessionTaskContext();
  const sessionItems = useSessionTaskList();
  const [expanded,setExpanded]=useState<string[]>([]);
  const [counts,setCounts]=useState<Record<string,number>>({});
  const navigationStarted=useRef(Date.now());
  const locatedChildren=useRef(new Set<string>());
  const [pins,setPins]=useState<Record<string,string[]>>({});
  /** 选择项目或会话后展开对应项目；设置返回保留当时的列表。 */
  function revealProject(){if(currentWorkspaceId)setExpanded(function include(ids){return ids.includes(currentWorkspaceId)?ids:[...ids,currentWorkspaceId];});}
  useEffect(revealProject,[currentWorkspaceId,currentSessionId]);
  /** 本机按项目读写图钉，兼容已有和空存储。 */
  function readPins(id:string):string[]{
    try{const value=JSON.parse(localStorage.getItem("autopilot.work.pins."+id)??"[]");return Array.isArray(value)?value.filter(function string(v){return typeof v==="string";}):[];}catch{return [];}
  }
  function loadPins(){setPins(Object.fromEntries(workspaces.map(function project(w){return [w.workspaceId,readPins(w.workspaceId)];})));}
  useEffect(function syncPins(){
    loadPins();
    window.addEventListener?.("storage",loadPins);
    window.addEventListener?.("work-pins-changed",loadPins);
    return function leave(){window.removeEventListener?.("storage",loadPins);window.removeEventListener?.("work-pins-changed",loadPins);};
  },[workspaces]);
  function pin(id:string,chat:string){
    const old=readPins(id);
    const next=old.includes(chat)?old.filter(function other(v){return v!==chat;}):[...old,chat];
    try{localStorage.setItem("autopilot.work.pins."+id,JSON.stringify(next));setPins(function update(previous){return {...previous,[id]:next};});window.dispatchEvent(new Event("work-pins-changed"));}catch{notice.error("置顶保存失败");}
  }
  /** 改名成功后从所属项目重新读取真实标题。 */
  async function rename(id:string,chat:string,title:string){
    try{
      const result=await fetch(sessionApiUrl(id,chat)!,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({title})});
      if(!result.ok)throw new Error();
      await refreshSessions(id);
      return true;
    }catch{notice.error("改名失败，请核对会话是否可写");return false;}
  }
  // 只读取当前工作区的协作归属；Chat 与未选工作区不发请求，其他工作区不在此重复扫描。
  // 归属代次由协作事件驱动递增，新子会话创建后不必等会话列表长度变化才重新读取。
  const { groups,membershipByThread } = useThreadGroups({ workspaceId: currentWorkspaceId, enabled: !isChat && Boolean(currentWorkspaceId), refreshKey: `${threadGroupRevision}:${threadDirectoryRevisions?.[currentWorkspaceId] ?? 0}` });
  /** 当前会话所属协作组；没有组时不建立事件流，避免为空闲会话长期占用连接。 */
  const currentGroupId = currentSessionId ? membershipByThread.get(currentSessionId)?.groupId ?? null : null;

  // 由根布局集中观察当前协作组的事件流，列表刷新与归属读取只在 Provider 内扇出一次。
  useEffect(function watchCurrentThreadGroup() {
    observeThreadGroup(currentWorkspaceId, isChat ? null : currentGroupId);
  }, [currentWorkspaceId, isChat, currentGroupId, observeThreadGroup]);

  /** 复制独立会话链接；链接只含 URL 中已有的不透明标识。 */
  async function handleCopyLink(workspaceId: string, sessionId: string): Promise<void> {
    try {
      const absolute = new URL(conversationUrl(workspaceId, sessionId), window.location.origin).toString();
      await navigator.clipboard.writeText(absolute);
      notice.success("已复制会话链接");
    } catch {
      notice.error("复制失败，请手动复制地址栏链接");
    }
  }

  /** 切换指定工作区分组的折叠/展开状态。 */
  function toggleWorkspaceCollapsed(workspaceId: string): void {
    setExpanded(function toggle(ids){return ids.includes(workspaceId)?ids.filter(function other(id){return id!==workspaceId;}):[...ids,workspaceId];});
  }

  type Removal={kind:"session";workspaceId:string;sessionId:string;name:string}|{kind:"project";workspace:WorkspaceSummary;name:string};
  const [removal,setRemoval]=useState<Removal|null>(null);
  const pendingRemoval=useRef<Removal|null>(null);
  /** 打开时固定项目、会话以及显示名；只有对应确认按钮可消费此目标。 */
  function askRemoval(target:Removal){
    pendingRemoval.current=target;
    setRemoval(target);
  }
  /** 取消与 Escape 只撤下确认卡。 */
  function cancelRemoval(){pendingRemoval.current=null;setRemoval(null);}
  /** 先同步消费意图再发请求，连续点击只能执行一次。 */
  function confirmRemoval(){
    if(!removal || pendingRemoval.current!==removal)return;
    cancelRemoval();
    if(removal.kind==="session")void deleteSession(removal.workspaceId,removal.sessionId);
    else void forgetProject(removal.workspace);
  }
  const creating = useRef(false);
  /** 为点击的项目立即创建会话，沿用输入框的首次聚焦入口。 */
  async function createWork(workspaceId:string) {
    if (creating.current) return;
    creating.current = true;
    const origin = window.location.href;
    try {
      if(await createAndOpenWork(workspaceId,function stillHere(){return window.location.href===origin;}))onNavigate?.();
      await refreshSessions(workspaceId);
    } catch { notice.error("新建会话失败"); }
    finally { creating.current = false; }
  }
  /** 注销成功后才退出当前项目。 */
  async function forgetProject(workspace:WorkspaceSummary) {
    if (!await removeWorkspace(workspace.workspaceId)) { notice.error("项目移除失败，请核对活动任务后重试"); return; }
    if (readConversationTarget(new URLSearchParams(window.location.search)).scope === workspace.workspaceId) navigateChat(conversationUrl(""),true);
  }
  /** 立即打开空白 Chat；Session 延迟到首次发送时创建，避免运行中长流阻塞新建。 */
  function handleNewSession(): void {
    if(!isChat && !workspaces.some(function usable(w){return w.workspaceId===currentWorkspaceId && w.available && w.trustStatus==="trusted";})){
      setWorkspacePickerOpen(true,true);
      onNavigate?.();
      return;
    }
    if (!isChat) { void createWork(currentWorkspaceId); return; }
    navigateChat(conversationUrl(currentWorkspaceId, "", "none", crypto.randomUUID()));
    onNavigate?.();
  }

  /** 普通 Work 先确认，Chat 保留原有删除入口。 */
  function handleDelete(workspaceId:string,id:string){
    if(isChat){void deleteSession(workspaceId,id);return;}
    const name=sessionItems.find(function match(item){return item.workspaceId===workspaceId && item.id===id;})?.session.title ?? "当前会话";
    askRemoval({kind:"session",workspaceId,sessionId:id,name});
  }
  /** 对确认时绑定的目标执行删除，并校准对应项目的列表。 */
  async function deleteSession(workspaceId:string,id:string){
    try {
      const response = await fetch(sessionApiUrl(workspaceId, id)!, { method: "DELETE" });

      if (!response.ok) { const failure = await response.json().catch(() => ({})); notice.error(failure.error || "删除失败"); return; }
      removeSession(workspaceId, id);
      if(!isChat && readPins(workspaceId).includes(id))pin(workspaceId,id);
      const selected=readConversationTarget(new URLSearchParams(window.location.search));
      if (selected.scope === workspaceId && selected.sessionId === id) {
        navigateChat(conversationUrl(workspaceId), true);
      }
      await refreshSessions(workspaceId);
    } catch {
      notice.error("删除失败");
    }
  }

  /** 从已同步列表中读取目标工作区的会话，避免 Sidebar 保存第二份选择状态。 */
  function getWorkspaceSessions(workspace: WorkspaceSummary) {
    return sessionItems.filter(function belongsToWorkspace(item) { return item.workspaceId === workspace.workspaceId; });
  }

  /** 空项目也保留项目操作，失效目录仅供移除。 */
  const visibleWorkspaceGroups = workspaces

    .map(function attachWorkspaceSessions(workspace) {
      const id=workspace.workspaceId;
      const items = getWorkspaceSessions(workspace);
      const known=new Set(items.map(function identity(item){return item.id;}));
      const placeholders:SidebarSessionItem[]=[];
      if(id===currentWorkspaceId)for(const group of groups??[])for(const member of group.members){
        if(!member.parentThreadId || known.has(member.threadId))continue;
        known.add(member.threadId);
        placeholders.unshift({workspaceId:id,id:member.threadId,key:id+"\u0000"+member.threadId,phase:"idle",terminalNotice:null,
          session:{id:member.threadId,title:member.title||"新协作会话",createdAt:member.createdAt,updatedAt:member.createdAt,status:"active",runtimeStatus:"idle"}});
      }
      const ordered=[...placeholders,...orderSessionsByParent(items,membershipByThread)];
      const pinned=pins[id]??[];
      const sorted=[...ordered.filter(function top(i){return pinned.includes(i.id);}),...ordered.filter(function normal(i){return !pinned.includes(i.id);})];
      const approvals=items.filter(function approval(i){return i.phase==="waiting_approval";});
      const answers=items.filter(function answer(i){return i.phase==="waiting_user_input";});
      const attention=[...approvals,...answers,...items.filter(function running(i){return i.phase==="running" || i.phase==="starting";})];
      const pending=new Set([...attention,...items.filter(function unread(i){return i.terminalNotice;})].map(function key(i){return i.id;}));
      const newChildren:string[]=[];
      if(id===currentWorkspaceId){
        pending.add(currentSessionId);
        for(const group of groups??[])for(const member of group.members){
          if(member.parentThreadId && member.createdAt>=navigationStarted.current && !locatedChildren.current.has(id+":"+member.threadId)){
            pending.add(member.threadId);newChildren.push(id+":"+member.threadId);
          }
        }
      }
      const auto=sorted.slice(0,50).reduce(function locate(max,i,index){return pending.has(i.id)?index+1:max;},0);
      const limit=Math.max(counts[id]??5,Math.ceil(auto/5)*5);
      const visible=sorted.filter(function show(item,index){return index<limit || pending.has(item.id);});
      return {
        workspace,
        items,
        // 展示顺序按真实父子归属生成；会话自身更新时间只决定同级顺序。
        orderedItems:visible,newChildren,limit,hidden:sorted.length-visible.length,attention,approvals,answers,
        visibleThreadIds: new Set(items.map(function toThreadId(item) { return item.session.id; })),
      };
    });

  /** 自动定位展开的页面保持到用户显式收起。 */
  function keepLocatedPage(){
    for(const group of visibleWorkspaceGroups)for(const child of group.newChildren)locatedChildren.current.add(child);
    const updates=visibleWorkspaceGroups.filter(function larger(g){return g.limit>(counts[g.workspace.workspaceId]??5);});
    if(updates.length)setCounts(function remember(old){return {...old,...Object.fromEntries(updates.map(function pair(g){return [g.workspace.workspaceId,g.limit];}))};});
  }
  useEffect(keepLocatedPage,[visibleWorkspaceGroups,counts]);
  /** 折叠项目和窄栏共用同一个目标定位。 */
  function locate(id:string,chat:string){
    onExpand?.();setExpanded(function include(ids){return [...new Set([...ids,id])];});
    selectConversation(id,chat);onNavigate?.();
  }
  if(compact && !isChat)return <nav aria-label="折叠的 Work 导航" className="flex min-h-0 flex-col items-center gap-1 overflow-y-auto py-2">
    <button type="button" className="grid size-8 shrink-0 place-items-center rounded-md hover:bg-hover" aria-label="展开会话列表" title="展开会话列表" onClick={onExpand}><PanelLeft size={18} aria-hidden="true" /></button>
    <button type="button" className="grid size-8 shrink-0 place-items-center rounded-md hover:bg-hover" aria-label="新建会话" title="新建会话" onClick={handleNewSession}><Plus size={18} aria-hidden="true" /></button>
    {visibleWorkspaceGroups.filter(function pending(group) { return group.approvals.length || group.answers.length; }).map(function alert(group) {
      const approvals = group.approvals.length;
      const answers = group.answers.length;
      const label = `${group.workspace.displayName}，${approvals} 个待审批，${answers} 个待回答`;
      return <button key={group.workspace.workspaceId} type="button" className="flex w-full shrink-0 flex-col items-center gap-1 rounded-md py-1 text-xs tabular-nums hover:bg-hover" aria-label={label} title={label} onClick={function open() { locate(group.workspace.workspaceId, group.attention[0].id); }}>
        {approvals > 0 && <span className="inline-flex items-center gap-1 whitespace-nowrap"><Hand size={13} aria-hidden="true" />{approvals > 99 ? "99+" : approvals}</span>}
        {answers > 0 && <span className="inline-flex items-center gap-1 whitespace-nowrap"><CircleHelp size={13} aria-hidden="true" />{answers > 99 ? "99+" : answers}</span>}
      </button>;
    })}
    <Link className="grid size-8 shrink-0 place-items-center rounded-md hover:bg-hover" aria-label="设置" title="设置" href={settingsUrl(currentWorkspaceId,currentSessionId,target.retrievalMode,searchParams.get("draft")??undefined)}><Settings size={16} aria-hidden="true" /></Link>
  </nav>;
  return (
    <>
      {removal && createPortal(<div className="fixed inset-0 z-[60] flex items-start justify-center bg-ink/70 pt-[30vh]">
        <div className="relative w-72 max-w-[calc(100vw-2rem)]">
          <Popconfirm open title={removal.kind==="session"?"删除会话":"移除项目"}
            description={removal.kind==="session"?"删除「"+removal.name+"」及其会话历史？":"移除项目「"+removal.name+"」？项目文件和会话历史会保留。"}
            confirmText={removal.kind==="session"?"确认删除会话":"确认移除项目"} cancelText="取消" onCancel={cancelRemoval} onConfirm={confirmRemoval}/>
        </div></div>,document.body)}
      {/* 新建对话按钮 */}
      <div className="px-3 py-3">
        <button
          onClick={handleNewSession}
          className="w-full flex items-center justify-center gap-2 px-3 py-2.5
            bg-ink text-ink-on-dark font-bold border-2 border-ink disabled:cursor-not-allowed disabled:opacity-60
            hover:bg-ink-soft transition-colors text-sm"
        >
          {isChat ? "+ 新建 Chat" : currentWorkspaceId ? "+ 新建 Work 任务" : "请先选择工作区"}
        </button>
      </div>

      {/* 对话列表区 */}
      <nav className="flex-1 overflow-y-auto px-2">
        {loading && (
          <p className="px-3 py-2 text-xs text-muted">加载中…</p>
        )}

        {!loading && isChat && sessionItems.filter((item) => item.workspaceId === CHAT_SCOPE).map((item) => <SessionRow key={item.key} item={item} currentWorkspaceId={currentWorkspaceId} currentSessionId={currentSessionId} onNavigate={onNavigate} onDelete={handleDelete} onCopyLink={handleCopyLink} />)}
        {!loading && !isChat && threadEventsState === "reconnecting" && (
          <p className="px-3 py-1 text-xs text-muted">协作事件连接中断，正在重连…</p>
        )}
        {!loading && !isChat && visibleWorkspaceGroups.map(function renderWorkspaceGroup(group) {
          const { workspace, orderedItems, visibleThreadIds } = group;
          const collapsed = !expanded.includes(workspace.workspaceId);
          return <section key={workspace.workspaceId} className="mb-3">
            <div className="group/project flex items-center gap-0.5 rounded-md px-2 hover:bg-hover"><button
              type="button"
              onClick={function handleToggleGroup() { toggleWorkspaceCollapsed(workspace.workspaceId); }}
              aria-expanded={!collapsed}
              className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md text-sm text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
            >
              {collapsed ? <ChevronRight size={12} className="shrink-0" aria-hidden="true" /> : <ChevronDown size={12} className="shrink-0" aria-hidden="true" />}
              {collapsed ? <Folder size={15} className="shrink-0" aria-hidden="true" /> : <FolderOpen size={15} className="shrink-0" aria-hidden="true" />}
              <span className="min-w-0 flex-1 truncate text-left">{workspace.displayName}</span>
              <span className="sr-only">{collapsed ? "展开会话列表" : "折叠会话列表"}</span>
            </button>
            {collapsed && group.attention.length>0 && <button type="button" className="shrink-0 whitespace-nowrap px-1 text-xs text-muted hover:text-ink" aria-label="定位待处理会话" onClick={function open(){locate(workspace.workspaceId,group.attention[0].id);}}>{group.approvals.length>0 && "✋"+group.approvals.length}{group.answers.length>0 && "？"+group.answers.length}{!group.approvals.length && !group.answers.length && "执行中"}</button>}
            <button aria-label={"在"+workspace.displayName+"新建会话"} disabled={!workspace.available || workspace.trustStatus!=="trusted"} onClick={function add(){void createWork(workspace.workspaceId);}} title="在项目中新建会话" className="grid size-6 shrink-0 place-items-center rounded-md hover:bg-selected disabled:opacity-40"><Plus size={15} aria-hidden="true" /></button>
            <button aria-label={"移除项目"+workspace.displayName} onClick={function forget(){askRemoval({kind:"project",workspace,name:workspace.displayName});}} title="移除项目" className="grid size-6 shrink-0 place-items-center rounded-md text-muted hover:bg-selected hover:text-error"><Trash2 size={14} aria-hidden="true" /></button></div>
            {!collapsed && orderedItems.map(function renderWorkspaceSession(item) {
              return <SessionRow key={item.key} item={item} currentWorkspaceId={currentWorkspaceId} currentSessionId={currentSessionId} pinned={pins[workspace.workspaceId]?.includes(item.id)} onPin={function toggle(){pin(workspace.workspaceId,item.id);}} onRename={function save(title){return rename(workspace.workspaceId,item.id,title);}} membership={workspace.workspaceId===currentWorkspaceId?membershipByThread.get(item.session.id):undefined} depth={resolveSessionDepth(item.session.id, membershipByThread, visibleThreadIds)} onNavigate={onNavigate} onDelete={handleDelete} onCopyLink={handleCopyLink} />;
            })}
            {!collapsed && group.hidden>0 && <button onClick={function more(){setCounts({...counts,[workspace.workspaceId]:group.limit+5});}}>展开其余 {group.hidden} 个会话</button>}
            {!collapsed && group.limit>5 && <button onClick={function less(){setCounts({...counts,[workspace.workspaceId]:5});}}>收起</button>}
          </section>;
        })}

        {!loading && (isChat ? !sessionItems.some((item) => item.workspaceId === CHAT_SCOPE) : visibleWorkspaceGroups.length === 0) && <p className="px-3 py-2 text-xs text-muted">暂无历史会话</p>}
      </nav>

      {/* 底部导航 */}
      <div className="divider-dotted !my-0 mx-4" />
      <div className="px-3 py-3 space-y-1">
        {isChat && <Link
          href="/chat/knowledge"
          onClick={onNavigate}
          className="flex items-center gap-2 px-3 py-2 text-sm text-ink hover:bg-ink hover:text-ink-on-dark transition-colors"
        >
          资源目录
        </Link>}
        <Link
          href={settingsUrl(currentWorkspaceId,currentSessionId,target.retrievalMode,searchParams.get("draft")??undefined)}
          onClick={onNavigate}
          className="flex items-center gap-2 px-3 py-2 text-sm text-ink hover:bg-ink hover:text-ink-on-dark transition-colors"
        >
          设置
        </Link>
        <Link
          href="/"
          className="flex items-center gap-2 px-3 py-2 text-sm text-ink hover:bg-ink hover:text-ink-on-dark transition-colors"
        >
          ← 返回首页
        </Link>

      </div>
    </>
  );
}
