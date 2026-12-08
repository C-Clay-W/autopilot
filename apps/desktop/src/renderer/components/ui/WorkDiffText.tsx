// 对照 DS 的新增、删除、区块、上下文配色，保留 Git 文件头与工作树快照来源。
import { File, FileCode, FileText, Braces, Copy } from "lucide-react";
import { useEffect,useRef,useState } from "react";
import type { BranchDiff, WorkDiffFile } from "../../../shared/work/work-file-types";
/** 在点击事件内写入剪贴板，适用于插件 Shadow DOM 和 Desktop 原生面板。 */
export function copyWorkText(text:string,button:HTMLButtonElement):boolean{
  const field=document.createElement("textarea");
  field.value=text;field.className="fixed left-0 top-0 size-px opacity-0";
  document.body.append(field);
  try{field.select();return document.execCommand("copy");}catch{return false;}finally{field.remove();button.focus();}
}
/** 展开单个文件才创建 Diff 行；较大的未跟踪文件按已列出的指纹读取。 */
export function WorkDiffFileRow({file,load,cancel,initiallyOpen=false,onExpanded}:{file:WorkDiffFile;load(key:string,id:string):Promise<BranchDiff>;cancel?(id:string):void;initiallyOpen?:boolean;onExpanded?(open:boolean):void}){
  const [open,setOpen]=useState(initiallyOpen);
  const [result,setResult]=useState<{key:string;file?:WorkDiffFile}>();
  const [attempt,retry]=useState(0);
  const loader=useRef(load);loader.current=load;
  function read(){const key=file.fileKey;if(!open || !key)return;let current=true;const id=crypto.randomUUID();
    void loader.current(key,id).then(function loaded(branch){if(current)setResult({key,file:branch.files[0]});},function missing(){if(current)setResult({key});});
    return function leave(){current=false;cancel?.(id);};
  }
  useEffect(read,[open,file.fileKey,attempt]);
  const selected=file.fileKey?(result?.key===file.fileKey?result.file:undefined):file;
  const suffix=file.filePath.split(".").at(-1)?.toLowerCase();
  const Icon=suffix==="md"?FileText:suffix==="tsx"?Braces:suffix==="ts"?FileCode:File;
  const [copyStatus,setCopyStatus]=useState("");
  const timer=useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** 每行单独计时，卸载时清理。 */
  function cleanupCopy(){return function clear(){clearTimeout(timer.current);};}
  useEffect(cleanupCopy,[]);
  return <details className="border-b border-border" open={open} onToggle={function toggle(event){setOpen(event.currentTarget.open);onExpanded?.(event.currentTarget.open);}}><summary className="cursor-pointer py-2"><span className="inline-flex w-[95%] items-center gap-2 align-middle"><Icon size={14} className="shrink-0"/><span className="break-all">{file.filePath}</span> {file.unknownStats?<span className="text-muted">完整统计不可用</span>:<><span className="text-success">+{file.added}</span> <span className="text-error">−{file.removed}</span></>}<button type="button" title={copyStatus||"复制路径"} className="ml-auto shrink-0 text-muted hover:text-ink" aria-label={"复制路径 "+file.filePath} onClick={function copy(e){e.preventDefault();e.stopPropagation();setCopyStatus(copyWorkText(file.filePath,e.currentTarget)?"已复制":"复制失败");clearTimeout(timer.current);timer.current=setTimeout(function reset(){setCopyStatus("");},3000);}}>{copyStatus||<Copy size={14}/>}</button></span></summary>
    {open && (selected?<WorkDiffText file={selected} numbered/>:result?.key===file.fileKey?<p>工作树内容已变化或无法读取，请重新打开 Changes。 <button onClick={function again(){setResult(undefined);retry(function next(n){return n+1;});}}>重试读取</button></p>:<p>正在读取完整文本…</p>)}</details>;
}
/** 按 hunk 的新旧行数识别内容，行首连续加减号也可出现在真实源码中。 */
export function WorkDiffText({file,numbered=false}:{file:WorkDiffFile;numbered?:boolean}){
  let oldLeft=0,newLeft=0,oldLine=0,newLine=0;
  const lines=file.diffText.split("\n");
  const unified=lines.some(function header(line){return line.startsWith("@@") || line.startsWith("diff --git ") || line.startsWith("--- ");});
  return <pre className="max-w-full overflow-x-auto rounded border border-border bg-bg py-1 text-xs leading-5"><code>{lines.map(function render(line,i){
    const hunk=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    let number:number|undefined;
    let tone="border-transparent text-ink";
    if(file.snapshot){
      if(i===0)tone=file.snapshot==="deleted"?"border-error bg-error/10 text-error":"border-transparent text-muted";
      else if(!file.unknownStats && file.snapshot!=="deleted" && i<=file.added && !(file.fileKey && i===lines.length-1)){
        number=i;if(file.snapshot==="added")tone="border-success bg-success/10 text-success";
      }
    }else if(hunk){
      oldLine=Number(hunk[1]);newLine=Number(hunk[3]);oldLeft=Number(hunk[2]??1);newLeft=Number(hunk[4]??1);tone="border-accent bg-selected text-accent";
    }else if(oldLeft>0 || newLeft>0 || !unified){
      if(line.startsWith("+")){if(newLeft>0)number=newLine++;newLeft--;tone="border-success bg-success/10 text-success";}
      else if(line.startsWith("-")){if(oldLeft>0)number=oldLine++;oldLeft--;tone="border-error bg-error/10 text-error";}
      else if(line.startsWith(" ")){if(newLeft>0)number=newLine++;oldLine++;oldLeft--;newLeft--;}
    }else tone="border-transparent text-muted";
    return <span key={i} className={"block min-w-max border-l-2 px-2 "+tone}>{numbered && <span aria-hidden="true" className="mr-2 inline-block w-10 select-none text-right text-muted">{number}</span>}{line||" "}</span>;
  })}</code></pre>;
}
