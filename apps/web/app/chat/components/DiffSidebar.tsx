/**
 * Diff 侧边栏面板：把共享 Presentation 的安全 edit diff 事实呈现为按 Turn 分区的文件修改视图。
 * 数据由 diff-sidebar-model 派生，行级渲染与统计复用 ToolCard 导出，不读取 raw 工具输出。
 */
"use client";

import { ChevronsDownUp, ChevronsUpDown, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {WorkDiffFileRow} from "../../../../desktop/src/renderer/components/ui/WorkDiffText";
import type {WorkDiffFile} from "../../../../desktop/src/shared/work/work-file-types";
import type { AgentPresentationItem } from "@autopilot-agent/presentation";
import { selectDiffSections } from "./diff-sidebar-model";

interface DiffSidebarProps {
  url?:string;target?:{turn:string};
  /** 面板开关状态由 chat-page-content 持有；关闭时不渲染任何 DOM。 */
  open: boolean;
  onClose: () => void;
  /** 桌面端面板宽度（px），由 chat-page-content 持有并经分隔条拖动调整；窄屏 overlay 不消费该值。 */
  width: number;
  /** 共享 Presentation 的安全展示事实（只读消费）。 */
  items: AgentPresentationItem[];
  /** 在途 Turn 的 id；存在时作为"本轮"范围，否则回退到最后一个含 diff 的 Turn。 */
  activeTurnId?: string;
  lastReplyTurnId?:string;
  turnStartedAt?:Record<string,string>;
}

const rememberedScopes=new Map<string,string>();
/** 查询身份包含会话和范围，离开后立即释放服务器订阅。 */
export default function DiffSidebar({open,onClose,items,activeTurnId,lastReplyTurnId,turnStartedAt,url,target}:DiffSidebarProps){
  const [scope,setScope]=useState(url?rememberedScopes.get(url)??"Branch":"turn");
  const [attempt,retry]=useState(0);
  const [revision,setRevision]=useState(0);
  const expanded=useRef(new Set<string>());
  const details=useRef(new Map<string,AbortController>());
  const [result,setResult]=useState<{key:string;groups:{id:string;files:WorkDiffFile[]}[];label?:string;error?:boolean}>();
  const header=useRef<HTMLDivElement>(null);
  const legacy=useMemo(function history(){return selectDiffSections(items,"all",undefined);},[items]);
  const turns=Object.keys(turnStartedAt??{}).sort(function ordered(a,b){return Date.parse(turnStartedAt![a])-Date.parse(turnStartedAt![b]);});
  if(url){
    for(const item of items)if("turnId" in item && !turns.includes(item.turnId))turns.push(item.turnId);
    if(target && !turns.includes(target.turn))turns.push(target.turn);
  }
  for(const section of legacy)if(!turns.includes(section.turnId))turns.push(section.turnId);
  const lastObserved=items.findLast(function identifiable(i){return "turnId" in i;});
  const latest=(activeTurnId||lastReplyTurnId)??(turnStartedAt?Object.keys(turnStartedAt).sort(function time(a,b){return Date.parse(turnStartedAt[a])-Date.parse(turnStartedAt[b]);}).at(-1):undefined)??(lastObserved && "turnId" in lastObserved?lastObserved.turnId:undefined);
  const menuTurns=url?turns:legacy.map(function id(s){return s.turnId;});
  /** 启动时间缺失或排序不唯一时，只展示原始身份。 */
  function turnLabel(id:string){
    const starts=turnStartedAt??{};
    const times=turns.map(function time(t){return Date.parse(starts[t]);});
    if(!times.every(Number.isFinite) || new Set(times).size!==times.length || !turns.includes(id))return "回合 "+id;
    return "第 "+(turns.indexOf(id)+1)+" 轮 · "+id.slice(0,8);
  }
  const git=["Branch","Uncommitted","Unstaged"].includes(scope);
  const ids=git?[]:scope==="all"?turns:scope==="turn"?[latest].filter((v):v is string=>!!v):[scope];
  const key=JSON.stringify([url,scope,ids]);
  const fallback=useRef(legacy);fallback.current=legacy;
  /** 选择历史消息时，即使已在同一面板也切到该轮。 */
  function selectTarget(){if(target){setScope(target.turn);if(url)rememberedScopes.set(url,target.turn);}}
  useEffect(selectTarget,[target]);
  function focus(){if(open)header.current?.focus();}
  useEffect(focus,[open]);
  function load(){
    if(!open || !url)return;
    const controller=new AbortController();
    async function query(){
      try{
        const groups:{id:string;files:WorkDiffFile[]}[]=[];
        let label:string|undefined;
        for(const id of git?[scope]:ids){
          const response=await fetch(url+"?"+new URLSearchParams(git?{scope:id}:{turn:id}),{signal:controller.signal,cache:"no-store"});
          if(!response.ok)throw new Error();
          const data=await response.json();
          if(git)label=data.label;
          const files:WorkDiffFile[]=data.files;
          if(!git){for(const old of fallback.current.find(function same(s){return s.turnId===id;})?.files??[])if(!files.some(function known(f){return f.filePath===old.filePath;}))files.push({...old,diffText:old.diffText+"\n已保存的工具摘要"});}
          if(files.length)groups.push({id,files});
        }
        if(!controller.signal.aborted)setResult({key,label,groups});
      }catch{if(!controller.signal.aborted)setResult(function failed(old){return {key,groups:old?.key===key?old.groups:fallback.current.filter(function selected(s){return ids.includes(s.turnId);}).map(function summary(s){return {id:s.turnId,files:s.files};}),error:true};});}
    }
    void query();
    return function leave(){controller.abort();};
  }
  useEffect(load,[open,key,attempt,activeTurnId]);
  const shown=result?.key===key?result:undefined;
  const groups=url?shown?.groups??[]:legacy.filter(function selected(s){return scope==="all" || ids.includes(s.turnId);}).map(function group(s){return {id:s.turnId,files:s.files};});
  const count=groups.reduce(function sum(n,g){return n+g.files.length;},0);
  const [,redraw]=useState(0);
  const anyOpen=groups.some(function any(g){return g.files.some(function isOpen(f){return expanded.current.has(key+g.id+":"+f.filePath);});});
  const total=groups.flatMap(function files(g){return g.files;}).reduce(function count(sum,f){return {added:sum.added+f.added,removed:sum.removed+f.removed};},{added:0,removed:0});
  if(!open)return null;
  return <aside id="diff-sidebar" aria-label="Diff 侧边栏" className="flex min-h-0 flex-1 flex-col bg-bg" onKeyDown={function close(e){if(e.key==="Escape")onClose();}}>
    <div ref={header} tabIndex={-1} className="shrink-0 border-b-2 border-ink px-4 py-3">
      <h2 className="text-sm font-bold">文件修改 {count>0 && <small><span className="text-success">+{total.added}</span> <span className="text-error">−{total.removed}</span></small>}</h2>
      <div className="mt-2 flex flex-wrap items-center gap-1">
      <select aria-label="Diff 范围" className="h-8 min-w-0 max-w-full truncate rounded-md border border-ink/40 bg-card px-2 text-xs focus-visible:outline-2 focus-visible:outline-accent" value={scope} onChange={function choose(e){setScope(e.target.value);if(url)rememberedScopes.set(url,e.target.value);}}>
        {url && ["Branch","Uncommitted","Unstaged"].map(function opt(s){return <option key={s}>{s}</option>;})}
        <option value="turn">Last Turn · 本轮</option><option value="all">全部历史</option>
        {menuTurns.map(function opt(id){return <option key={id} value={id}>{turnLabel(id)}</option>;})}</select>
      {count>0 && <button type="button" aria-label={anyOpen?"全部收起":"全部展开"} title={anyOpen?"全部收起":"全部展开"} className="grid size-8 place-items-center rounded-md hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent" onClick={function toggle(){for(const g of groups)for(const f of g.files){const identity=key+g.id+":"+f.filePath;if(anyOpen)expanded.current.delete(identity);else expanded.current.add(identity);}setRevision(revision+1);}}>{anyOpen ? <ChevronsDownUp size={16} aria-hidden="true" /> : <ChevronsUpDown size={16} aria-hidden="true" />}</button>}
      <button type="button" aria-label="刷新" title="刷新" className="grid size-8 place-items-center rounded-md hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent" onClick={function refresh(){retry(attempt+1);}}><RefreshCw size={16} aria-hidden="true" /></button>
      </div>
    </div>
    <div className="min-h-0 flex-1 overflow-auto p-3 text-sm">{shown?.label && <p>{shown.label}</p>}
      {shown?.error && <p role="alert">读取变更失败。 <button onClick={function again(){retry(attempt+1);}}>重试</button></p>}
      {!count && !shown?.error && <p>{url && !shown?"正在读取…":"暂无文件编辑记录。"}</p>}
      {groups.map(function group(g){return <section key={g.id}>{!git && <h3>{turnLabel(g.id)}</h3>}{g.files.map(function row(f){
        const identity=key+g.id+":"+f.filePath;
        return <WorkDiffFileRow key={identity+":"+revision} file={f} initiallyOpen={expanded.current.has(identity)} onExpanded={function remember(value){if(expanded.current.has(identity)===value)return;if(value)expanded.current.add(identity);else expanded.current.delete(identity);redraw(function next(n){return n+1;});}}
        load={async function detail(fileKey,id){const c=new AbortController();details.current.set(id,c);try{const r=await fetch(url+"?"+new URLSearchParams({scope,fileKey}),{signal:c.signal,cache:"no-store"});if(!r.ok)throw new Error();return await r.json();}finally{details.current.delete(id);}}}
        cancel={function cancel(id){details.current.get(id)?.abort();}}/>;
      })}</section>;})}</div></aside>;
}
