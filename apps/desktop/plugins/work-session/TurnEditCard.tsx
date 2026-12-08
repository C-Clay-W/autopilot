// 回合编辑卡共享已保存的补丁，预览和撤销始终绑定卡片身份。
import {useEffect,useRef,useState} from "react";
import {FileText} from "lucide-react";
import {Button} from "../../src/renderer/components/ui/button";
import {WorkDiffText} from "../../src/renderer/components/ui/WorkDiffText";
import type {WorkDiffFile,WorkResults,WorkSessionBridge} from "../../src/shared/work/work-session-contract";

interface Props{
  host:WorkSessionBridge;
  target:{workspaceId:string;sessionId:string};
  turnId:string;
  files:WorkDiffFile[];
  frozenPatch?:WorkDiffFile[];
  showDiff(id:string):void;
  act(task:()=>Promise<unknown>):void;
}

/** 查看详情按需读取一次回合补丁；鼠标和键盘均按当前文件选取。 */
export function TurnEditCard({host,target,turnId,files,frozenPatch,showDiff,act}:Props){
  const [expanded,setExpanded]=useState(false);
  const [hover,setHover]=useState<string>(),[focus,setFocus]=useState<string>();
  const [above,setAbove]=useState(false);
  const selected=hover??focus;
  const [patch,setPatch]=useState<WorkDiffFile[]>(),[failure,setFailure]=useState(false);
  const [undo,setUndo]=useState<WorkResults["undoPreview"]>();
  const pending=useRef<Promise<WorkDiffFile[]>|undefined>(undefined);
  /** 切换文件共用请求；卡片移除后丢弃旧回执。 */
  function loadPatch(){
    if(!selected || patch || frozenPatch)return;
    let current=true;
    pending.current??=host.request({op:"turnDiff",...target,turnId});
    pending.current.then(function loaded(value){if(current){setPatch(value);setFailure(false);}},function failed(){pending.current=undefined;if(current)setFailure(true);});
    return function leave(){current=false;};
  }
  useEffect(loadPatch,[selected,patch,target.workspaceId,target.sessionId,turnId,host]);
  /** 以可视区域决定浮层方向，光标无需离开目标行。 */
  function position(el:HTMLElement){
    const viewport=el.closest(".work-scroll")?.getBoundingClientRect();
    const rect=el.getBoundingClientRect();
    setAbove(!!viewport && viewport.bottom-rect.bottom<180 && rect.top-viewport.top>viewport.bottom-rect.bottom);
  }
  /** 宿主预览返回一次性确认身份；取消仅关闭本地预览。 */
  function preview(){act(async function read(){setUndo(await host.request({op:"undoPreview",...target,turnId}));});}
  /** 确认只携带当前预览令牌，完成后显示宿主结果。 */
  function confirm(){const token=undo?.token;if(token)act(async function apply(){setUndo({files:[],message:await host.request({op:"undoConfirm",...target,turnId,token})});});}
  const rows=new Map<string,{added:number;removed:number;unknown:boolean}>();
  for(const f of files){
    const row=rows.get(f.filePath)??{added:0,removed:0,unknown:false};
    row.added+=f.added;row.removed+=f.removed;row.unknown||=!!f.unknownStats;rows.set(f.filePath,row);
  }
  const names=[...rows.keys()];
  const detail=(frozenPatch??patch)?.find(function same(f){return f.filePath===selected;});
  /** 统一展示整卡与单行的已知统计。 */
  function stats(added:number,removed:number){return <span className="inline-flex shrink-0 gap-2 text-xs"><span className="text-success">+{added}</span><span className="text-error">−{removed}</span></span>;}
  return <section className="rounded-lg border border-border bg-surface text-sm">
    <div className="flex flex-wrap items-center gap-2 px-3 py-2"><FileText size={18} aria-hidden="true"/>
      <div className="min-w-0 flex-1"><p className="truncate">Edited {names.length===1?names[0].split(/[\\/]/).pop():names.length+" 个文件"}</p>
        {!files.some(function unknown(f){return f.unknownStats;}) && stats(files.reduce(function sum(n,f){return n+f.added;},0),files.reduce(function sum(n,f){return n+f.removed;},0))}</div>
      {!frozenPatch && <><Button variant="ghost" size="sm" onClick={preview}>撤销</Button><Button variant="outline" size="sm" onClick={function open(){showDiff(turnId);}}>查看变更</Button></>}</div>
    {undo && <div className="border-t border-border p-3" role="group" aria-label="撤销预览"><p role="status">{undo.message}</p>
      {undo.files.map(function path(p){return <p key={p} className="break-all">{p}</p>;})}
      <Button variant="ghost" size="sm" onClick={function cancel(){setUndo(undefined);}}>{undo.token?"取消":"关闭"}</Button>
      {undo.token && <Button variant="destructive" size="sm" onClick={confirm}>确认撤销</Button>}</div>}
    {(expanded?names:names.slice(0,3)).map(function row(name){
      const counts=rows.get(name)!;
      return <div key={name} className="relative border-t border-border" onMouseEnter={function enter(e){position(e.currentTarget);setHover(name);}} onMouseLeave={function leave(){setHover(undefined);}}>
        <button className="flex w-full items-center justify-between gap-3 px-3 py-1 text-left hover:bg-hover focus-visible:bg-hover" onFocus={function enter(e){position(e.currentTarget);setFocus(name);}} onBlur={function leave(){setFocus(undefined);}} onKeyDown={function escape(e){if(e.key==="Escape"){setFocus(undefined);setHover(undefined);}}}><span className="truncate">{name}</span>{!counts.unknown && stats(counts.added,counts.removed)}</button>
        {selected===name && <div role="region" aria-label={name+" 差异"} className={"absolute inset-x-3 z-20 rounded-md border border-border bg-raised p-2 shadow-lg [&_pre]:max-h-40 [&_pre]:overflow-auto "+(above?"bottom-full":"top-full")}>{detail?<WorkDiffText numbered file={detail}/>:<p>{failure || patch || frozenPatch?"无法读取此文件的差异":"正在读取差异…"}</p>}</div>}
      </div>;
    })}
    {names.length>3 && <Button variant="ghost" size="sm" aria-expanded={expanded} onClick={function toggle(){setExpanded(!expanded);}}>{expanded?"收起":"展开其余 "+(names.length-3)+" 个文件"}</Button>}
  </section>;
}
