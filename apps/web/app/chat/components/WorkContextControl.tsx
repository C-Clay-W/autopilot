/** 输入框权限左侧的当前窗口用量，只显示 Core 已提供的当前快照。 */
import {useEffect,useId,useRef,useState} from "react";
import type {ContextUsageView} from "@autopilot-agent/core";
import ContextUsageDetails from "./ContextUsageDetails";
import Popconfirm from "./Popconfirm";

/** 窗口与当前 token 均已知时才绘制圆环；累计用量由顶栏单独展示。 */
export default function WorkContextControl({requestOpen,usage,canWrite,compacting,confirmOpen,setConfirm,compact,focusInput}:{requestOpen?:number;usage?:ContextUsageView;canWrite:boolean;compacting:boolean;confirmOpen:boolean;setConfirm:(open:boolean)=>void;compact:()=>Promise<void>;focusInput:()=>void}){
  const [open,setOpen]=useState(false);
  /** 命令和圆环展示同一个面板，未知用量仍可说明原因。 */
  function openRequested(){if(requestOpen)setOpen(true);}
  useEffect(openRequested,[requestOpen]);
  const root=useRef<HTMLDivElement>(null);
  const id=useId();
  const percent=usage && Number.isFinite(usage.currentContextTokens) && usage.currentContextTokens>0 && Number.isFinite(usage.contextWindowTokens) && usage.contextWindowTokens>0?Math.min(100,100*usage.currentContextTokens/usage.contextWindowTokens):undefined;
  /** Escape 与关闭按钮将焦点还给输入框。 */
  function close(){setOpen(false);focusInput();}
  useEffect(function listen(){
    if(!open)return;
    function outside(e:PointerEvent){if(!root.current?.contains(e.target as Node))setOpen(false);}
    function escape(e:KeyboardEvent){if(e.key==="Escape"){e.preventDefault();close();}}
    document.addEventListener("pointerdown",outside);document.addEventListener("keydown",escape);
    return function cleanup(){document.removeEventListener("pointerdown",outside);document.removeEventListener("keydown",escape);};
  },[open,focusInput]);

  return <div ref={root} className="contents">
    {usage && percent!==undefined && <button type="button" aria-label={"上下文已用 "+Math.round(percent)+"%"} aria-expanded={open} aria-describedby={id} onClick={function toggle(){if(open)close();else setOpen(true);}} className="group relative shrink-0 p-1 text-muted">
      <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2" opacity=".25"/><circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2" pathLength="100" strokeDasharray={percent+" "+(100-percent)} transform="rotate(-90 10 10)"/></svg>
      <span role="tooltip" id={id} className="pointer-events-none absolute bottom-full left-0 z-30 hidden w-max max-w-[70vw] border border-ink bg-card p-2 text-xs group-hover:block group-focus:block">已用 {usage.currentContextTokens.toLocaleString("en-US")} / 共 {usage.contextWindowTokens.toLocaleString("en-US",{notation:"compact",maximumFractionDigits:2})} token</span>
    </button>}
    {compacting && <span role="status" className="shrink-0 text-xs text-muted">压缩中…</span>}
    {open && <div role="dialog" aria-label="上下文用量" className="absolute bottom-full right-0 z-30 max-h-[45vh] w-full max-w-sm overflow-auto border-2 border-ink bg-card p-2"><div className="flex justify-between"><strong>上下文用量</strong><button type="button" onClick={close}>关闭</button></div><ContextUsageDetails inline usage={usage} canWrite={canWrite} compacting={compacting} onOpenCompactConfirm={function confirm(){setOpen(false);setConfirm(true);}}/><button type="button" disabled={!canWrite || compacting} onClick={function confirm(){setOpen(false);setConfirm(true);}}>压缩上下文</button></div>}
    <Popconfirm above open={confirmOpen} title="压缩上下文" description="压缩会重建模型上下文投影，不会删除原始聊天记录。" confirmText="确认压缩" cancelText="取消" onConfirm={function submit(){void compact();}} onCancel={function cancel(){setConfirm(false);}}/>
  </div>;
}
