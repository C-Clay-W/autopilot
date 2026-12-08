/** 普通 Work 聊天栏统一处理外部图片与助手正文选文；面板和输入框共用一个落点。 */
import {useEffect,useRef,useState,type Dispatch,type SetStateAction,type ReactNode} from "react";
import type {ReplyQuote} from "@/lib/work-prompt";

/** 临时叠层归当前会话，草稿和文件仍由既有提交入口持有。 */
export default function WorkChatSurface({enabled,isChat,sessionId,setQuotes,handleDrop,children}:{enabled:boolean;isChat:boolean;sessionId:string;setQuotes:Dispatch<SetStateAction<ReplyQuote[]>>;handleDrop:(event:React.DragEvent)=>void;children:ReactNode}){
  const [selection,setSelection]=useState<{messageId:string;text:string;x:number;y:number}>();
  const internalDrag=useRef(false);
  const [draggingImages,setDraggingImages] = useState(false);
  useEffect(function reset(){
    setSelection(undefined);setDraggingImages(false);internalDrag.current=false;
  },[enabled,sessionId]);
  useEffect(function dismissQuote(){
    if(!selection)return;
    function escape(event:KeyboardEvent){if(event.key==="Escape")setSelection(undefined);}
    function outside(event:PointerEvent){if(!(event.target as Element)?.closest("[data-add-quote]"))setSelection(undefined);}
    document.addEventListener("pointerdown",outside);document.addEventListener("keydown",escape);
    return function cleanup(){document.removeEventListener("pointerdown",outside);document.removeEventListener("keydown",escape);};
  },[selection]);
  /** 只允许同一助手正文内的原样选文，排除操作区。 */
  function readSelection(event:React.SyntheticEvent<HTMLElement>){
    if((event.target as Element).closest("button")?.textContent==="Add to chat")return;
    const selected=window.getSelection();
    if(!enabled || !selected?.rangeCount || !selected.toString().trim()){setSelection(undefined);return;}
    const range=selected.getRangeAt(0);
    const start=range.startContainer.nodeType===Node.ELEMENT_NODE ? range.startContainer as Element : range.startContainer.parentElement;
    const body=start?.closest<HTMLElement>("[data-work-answer]");
    if(!body || !body.contains(range.endContainer) || !event.currentTarget.contains(body)){setSelection(undefined);return;}
    const rect=range.getBoundingClientRect();
    setSelection({messageId:body.closest<HTMLElement>("[data-work-source]")?.dataset.workSource??body.dataset.workAnswer!,text:selected.toString(),x:Math.min(innerWidth-95,Math.max(0,rect.left)),y:Math.max(0,rect.top-30)});
  }
  /** 仅接受外部图片文件拖入，忽略页面文本与链接。 */
  function hoverImages(event: React.DragEvent) {
    if(!enabled || internalDrag.current || !event.dataTransfer.types.includes("Files"))return;
    event.preventDefault();
    const supported=Array.from(event.dataTransfer.items).some(function image(item){return item.kind==="file" && (!item.type || /^image\/(png|jpeg|webp|gif)$/.test(item.type));});
    event.dataTransfer.dropEffect=supported?"copy":"none";
    setDraggingImages(supported);
  }
  return (
      <div onPointerUp={readSelection} onKeyUp={readSelection} onScrollCapture={function dismiss(){setSelection(undefined);}} className="relative flex min-h-0 min-w-0 flex-1 flex-col"
        onDragStartCapture={function start(){internalDrag.current=true;}} onDragEnter={hoverImages} onDragOver={hoverImages}
        onDragLeave={function leave(event){if(!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))setDraggingImages(false);}}
        onDragEnd={function end(){internalDrag.current=false;setDraggingImages(false);}}
        onDrop={function drop(event){if(!isChat && event.dataTransfer.types.includes("Files")){setDraggingImages(false);event.preventDefault();if(!internalDrag.current && enabled)handleDrop(event);}internalDrag.current=false;}}>
        {selection && enabled && <button data-add-quote type="button" className="fixed z-40 border-2 border-ink bg-card px-2 text-sm" style={{left:selection.x,top:selection.y}} onPointerDown={function keep(e){e.preventDefault();}} onClick={function add(){setQuotes(function append(rows){return [...rows,{id:crypto.randomUUID(),messageId:selection.messageId,text:selection.text}];});setSelection(undefined);window.getSelection()?.removeAllRanges();}}>Add to chat</button>}
        {draggingImages && enabled && <div role="status" className="pointer-events-none absolute inset-0 z-40 grid place-content-center justify-items-center gap-2 border-2 border-dashed border-accent bg-card/90 font-semibold"><svg aria-hidden="true" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1"/><path d="m3 18 6-6 4 4 3-3 5 5"/></svg>松开以添加</div>}
      {children}</div>
  );
}
