/// <reference lib="dom.iterable" />
// 独立安装的 Work 页面。导航只保存工作区/会话 ID，挂载与退订均不触发 Turn。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {validWorkPath,workFileKind} from "../../src/shared/work/work-file-path";
import {fileLocation,remarkWorkCitations,remarkWorkFiles,requestedWorkFile} from "./work-file-links";
import { UNKNOWN_WORK_FILE_FAILURE, workFileFailureReason } from "../../../web/app/chat/web-observation-groups";
import { useWorkProcessTransition } from "./work-process-transition";
import { FadingSpan, useWorkMarkdownFade } from "./work-markdown-fade";
import { TurnEditCard } from "./TurnEditCard";
import { WorkNavigation } from "./WorkNavigation";
import { ChevronsDownUp, ChevronsUpDown, ArrowDown, ArrowUp, Square, ImagePlus, Plus, Sparkles, Pin, Hand, Check, Copy, Pencil, ChevronUp, ChevronDown, LoaderCircle, MessageCircle, Quote, Terminal, X } from "lucide-react";
import { WORK_SLASH_COMMANDS, parseSlashAction } from "../../../cli/src/slash";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "../../src/renderer/components/ui/select";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "../../src/renderer/components/ui/dropdown-menu";
import ChainOfThought from "../../../web/app/chat/components/ChainOfThought";
import AskUserQuestionCard from "../../../web/app/chat/components/AskUserQuestionCard";
import ContextUsageDetails from "../../../web/app/chat/components/ContextUsageDetails";
import TodoListCard from "../../../web/app/chat/components/TodoListCard";
import {type DraftMention, remarkPromptLinks, replaceSkillRange, SkillText } from "./SkillText";
import type { WorkSkillMention } from "../../src/shared/work/work-session-contract";
import ToolCard from "../../../web/app/chat/components/ToolCard";
import { ThinkingIcon } from "../../../web/app/chat/components/ProcessIcons";
import { copyWorkText, WorkDiffFileRow } from "../../src/renderer/components/ui/WorkDiffText";
import { workPanelKey } from "../../src/shared/work/work-session-contract";
import type { WorkProcessItem } from "../../src/shared/work/work-session-contract";
import {highlightWorkFile} from "../../src/renderer/browser/work-file-highlight";
import {WorkJobsDialog} from "./WorkJobsDialog";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {visit} from "unist-util-visit";
import { gitScopes,type GitScope,type BranchDiff,type WorkResults, type WorkImage } from "../../src/shared/work/work-session-contract";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { Button } from "../../src/renderer/components/ui/button";
import { Tooltip,TooltipContent,TooltipProvider,TooltipTrigger } from "../../src/renderer/components/ui/tooltip";
import type { Interaction, WorkFolder, WorkLine, WorkSessionBridge, WorkView } from "../../src/shared/work/work-session-contract";

interface ReplyQuote { id:string; messageId:string; text:string }
interface WorkDraft {
  chosen?:{id:string;name:string}[];
  text:string; mentions:DraftMention[]; selected:string[]; files:File[]; quotes:ReplyQuote[]; pinned?:string[];
  delivery?:"steer"|"queue"; request?:{content:string;id:string;session:string;turnId?:string;delivery:"steer"|"queue"};
}
type Target = { workspaceId: string; sessionId: string };
type OpenLink = (url:string,reveal?:boolean,resolve?:boolean)=>void;
type ReadingAnchor={node:HTMLElement;message?:string;process?:string;block?:string;offset:number};
const lastKey = "autopilot.work.last-session";
const decisions = { allow_once: "允许一次", allow_session: "本会话允许", allow_workspace: "此工作区允许", deny: "拒绝" };

/** 按添加顺序附上来源和原文，围栏避开选文内部的同类标记，问题中的引用坐标保持原位。 */
function quotePrompt(prompt:string,quotes:ReplyQuote[]){
  let content=prompt;
  for(const quote of quotes){
    let length=3;
    for(const match of quote.text.matchAll(/~{3,}/g))length=Math.max(length,match[0].length+1);
    const fence="~".repeat(length);
    content+=(content?"\n\n":"")+"助手回复摘录（消息 "+quote.messageId+"）\n"+fence+"\n"+quote.text+"\n"+fence;
  }
  return content;
}

/** 仅解开完整的 Work 摘录后缀，同时兼容旧会话和收件箱。 */
function replyQuoteDisplay(content:string){
  const header=/(?:^|\n\n)助手回复摘录（消息 ([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})）\n(~{3,})\n/gi;
  for(let first=header.exec(content);first;first=header.exec(content)){
    const quotes:ReplyQuote[]=[];
    const start=first.index;
    let match:RegExpExecArray|null=first;
    while(match){
      const textStart=header.lastIndex;
      const close:string="\n"+match[2];
      const delimiter=content.indexOf(close+"\n\n",textStart);
      const end:number=delimiter<0 && content.endsWith(close)?content.length-close.length:delimiter;
      if(end<textStart)break;
      quotes.push({id:String(textStart),messageId:match[1],text:content.slice(textStart,end)});
      const next:number=end+close.length;
      if(next===content.length)return {prompt:content.slice(0,start),quotes};
      header.lastIndex=next;
      match=header.exec(content);
      if(match?.index!==next)break;
    }
    header.lastIndex=start+first[0].length;
  }
  return {prompt:content,quotes:[]};
}

/** 草稿和历史共用标签。Tooltip 留在当前插件的根内并跟随各标签定位。 */
function ReplyQuotes({quotes,remove,disabled}:{quotes:ReplyQuote[];remove?(id:string):void;disabled?:boolean}){
  const [anchor,setAnchor]=useState<HTMLDivElement|null>(null);
  const root=anchor?.getRootNode();
  return <TooltipProvider delayDuration={200}><div ref={setAnchor} className="mb-1 flex flex-wrap gap-1.5" aria-label="回复引用">{quotes.map(function quote(item,index){
    const label="引用 "+(index+1);
    return <div key={item.id} className="inline-flex items-center gap-1 rounded-md border border-border bg-hover px-2 py-0.5 text-xs">
      <Tooltip><TooltipTrigger asChild><span tabIndex={0} className="inline-flex items-center gap-1"><Quote size={12} aria-hidden="true"/>{label}</span></TooltipTrigger>
        <TooltipContent container={root instanceof ShadowRoot?root:undefined} side="top" collisionPadding={8} className="max-h-48 max-w-[min(28rem,calc(100vw-1rem))] overflow-auto whitespace-pre-wrap break-words p-3 text-sm">{item.text}</TooltipContent>
      </Tooltip>
      {remove && <button type="button" disabled={disabled} aria-label={"移除"+label} className="rounded p-0.5 text-muted hover:text-ink" onClick={function drop(){remove?.(item.id);}}><X size={13} aria-hidden="true"/></button>}
    </div>;
  })}</div></TooltipProvider>;
}

/** 在普通 CLI 目录上加入其手输别名与本地 TUI 视图。 */

/** 返回 Electron 的固定错误摘要。 */
function feedback(error: unknown) {
  const code = String(error).match(/\b(?:WORK|TURN|QUESTION|APPROVAL|SESSION|PROVIDER)_[A-Z_0-9]+\b/g)?.at(-1);
  const labels: Record<string,string> = { WORK_FORK_NOT_FOUND:"目标回复不属于此会话。", WORK_FORK_NOT_READY:"目标回复尚不能还原。",WORK_FORK_FAILED:"分叉未确认，请重试。", WORK_FILE_AMBIGUOUS:"请使用工作区相对路径以确定要打开的文件。", WORK_FILE_MISSING:"工作区中未找到该文件。", WORK_FILE_PATH:"无法访问此文件路径。", WORK_FILE_SCOPE:"当前会话的文件入口已失效，请重新打开会话。", WORK_FILE_CHANGED:"文件已发生变化，请重新操作。", WORK_FILE_UNAVAILABLE:"无法访问此文件，请检查读取权限。", WORK_LINK_MISSING:"目标会话已删除，或其工作区当前不可访问。", WORK_PERMISSION_CANCELLED:"已取消权限更改。", WORK_MODEL_UNAVAILABLE:"该模型当前无法用于此会话，请重新检查可选模型及思考强度。", WORK_IMAGE_LIMIT:"每条消息最多 10 张图片，合计 20 MB。", WORK_PREVIEW_UNAVAILABLE:"此预览当前无法在内置浏览器打开。", WORK_REQUEST_TIMEOUT:"宿主请求超时，请核对当前状态后重试。", WORK_RESULT_UNCONFIRMED: "宿主尚未确认恢复结果，请在当前会话核对并重试继续。", WORK_MODEL_SETTINGS_REQUIRED: "请先在设置 → 模型配置中保存主模型和凭据。", WORK_OTHER_OWNER: "任务由其他宿主执行或状态未确认，已保留入口。", WORK_STOP_PENDING: "停止结果尚未确认，请复查原回合。", WORK_WORKER_LOST: "Work 进程已断开，请重新启动 Desktop 后查看历史。", WORK_TRUST_REQUIRED: "此目录需要信任，请重新选择工作区。", WORK_INTERACTION_EXPIRED: "交互已失效，请查看最新会话状态。", WORK_DIRECTORY_UNAVAILABLE: "工作区目录不可用，请重新选择。", WORK_SESSION_READ_ONLY: "当前会话无法发送，请核对任务状态或新建对话。" };
  return code ? labels[code] ?? "操作失败 · " + code : "Work 请求失败，请重新打开会话。";
}

/** 只提供显示位置，路径文本由 Desktop 的隔离 preload 绘制。 */
function WorkspacePath({id,className}:{id:string;className:string}){
  return <span className={className} data-work-directory={id} ref={function attach(slot){slot?.dispatchEvent(new Event("work-directory-slot",{bubbles:true,composed:true}));}}/>;
}
/** 仅从当前 Session 读取存储的图片，切会话丢弃旧结果。 */
function AttachedImage({host,target,id,name}:{host:WorkSessionBridge;target:Target;id:string;name:string}){
  const [src,setSrc]=useState("");
  function load(){let active=true;void host.request({op:"image",...target,id}).then(function loaded(value){if(active)setSrc(value);},function missing(){if(active)setSrc("");});return function leave(){active=false;};}
  useEffect(load,[host,target.workspaceId,target.sessionId,id]);
  return <Thumbnail src={src} name={name}/>;
}
/** 同一方形尺寸用于草稿和历史，模态始终使用原图。 */
function Thumbnail({src,name,remove}:{src:string;name:string;remove?:()=>void}){
  const [expanded,setExpanded]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null),trigger=useRef<HTMLButtonElement>(null);
  function show(){if(!expanded || !dialog.current)return;const node=dialog.current;node.showModal();
    return function restore(){if(node.open)node.close();trigger.current?.focus();};}
  useEffect(show,[expanded]);
  return <div className="relative size-24 shrink-0"><button type="button" ref={trigger} disabled={!src} aria-label={"放大 "+name} className="size-full overflow-hidden rounded-lg bg-hover" onClick={function enlarge(){setExpanded(true);}}>{src?<img src={src} alt={name} className="size-full object-cover"/>:<span className="text-xs">{name}</span>}</button>
    {remove && <Button size="icon" variant="outline" className="absolute right-1 top-1 size-6 rounded-full" aria-label={"移除 "+name} onClick={remove}>×</Button>}
    {expanded && createPortal(<dialog role="dialog" ref={dialog} aria-label={name} className="fixed inset-0 m-auto max-h-[94vh] max-w-[94vw] rounded-lg bg-surface p-3 text-ink backdrop:bg-black/60" onClose={function close(){setExpanded(false);}} onClick={function backdrop(e){if(e.target===dialog.current)dialog.current?.close();}}>
      <div className="mb-2 flex items-center justify-between gap-3"><span>{name}</span><Button autoFocus onClick={function dismiss(){dialog.current?.close();}}>关闭</Button></div><img src={src} alt={name} className="max-h-[80vh] max-w-full object-contain"/></dialog>,document.body)}
  </div>;
}
/** 草稿随 File 创建及释放本地预览，上传继续读取原始 File。 */
function DraftThumbnail({file,remove}:{file:File;remove():void}){
  const [src,setSrc]=useState("");
  function preview(){const url=URL.createObjectURL(file);setSrc(url);return function release(){URL.revokeObjectURL(url);};}
  useEffect(preview,[file]);return <Thumbnail src={src} name={file.name} remove={remove}/>;
}
/** 复制当前代码节点，去掉 Markdown 渲染器额外附加的末尾换行。 */
function CodeBlock({children}:{children?:import("react").ReactNode}){
  const code=useRef<HTMLPreElement>(null);
  const [status,setStatus]=useState("");
  const timer=useRef<ReturnType<typeof setTimeout>>(undefined);
  function cleanup(){return function leave(){clearTimeout(timer.current);};}
  useEffect(cleanup,[]);
  function copy(event:import("react").MouseEvent<HTMLButtonElement>){
    const value=code.current?.textContent??"";
    clearTimeout(timer.current);
    setStatus(copyWorkText(value.replace(/\n$/,""),event.currentTarget)?"已复制":"复制失败");
    timer.current=setTimeout(function reset(){setStatus("");},2200);
  }
  return <div className="relative"><pre className="work-file-code" ref={code}>{children}</pre><button type="button" aria-label="复制代码块" title="复制代码块" className="absolute right-2 top-2 select-none rounded bg-surface p-1 text-muted hover:text-ink" onClick={copy}>{status==="已复制"?<Check size={14}/>:<Copy size={14}/>}</button><span role="status" className={status==="复制失败"?"select-none text-xs text-error":"sr-only select-none"}>{status}</span></div>;
}
/** 从同一组已打包的 SVG 选择背景主题对应的 Logo。 */
function ActiveLogo(){
  return <span aria-hidden="true" className="work-active-logo"><img alt="" className="work-light-mark" src={require("../../src/assets/agent-light.svg")}/><img alt="" className="work-dark-mark" src={require("../../src/assets/agent-dark.svg")}/></span>;
}
/** 在可阅读块上保留源码位置，追加流式文字后仍可定位同一段。 */
function readingBlocks(){
  return function annotate(tree:import("hast").Root){
    visit(tree,"element",function block(node){
      const start=node.position?.start.offset;
      if(start!==undefined && /^(?:p|h[1-6]|li|pre|tr)$/.test(node.tagName))node.properties["data-work-reading"]="markdown:"+start+":"+node.tagName;
    });
  };
}
/** 仅解析高亮器生成的已转义片段，保留文字节点以便流式渐显。 */
function highlightFences(){
  return function transform(tree:import("hast").Root){
    visit(tree,"element",function fence(node){
      if(node.tagName!=="code" || node.children.length!==1 || node.children[0].type!=="text")return;
      const classes=node.properties.className;
      const lang=Array.isArray(classes)?classes.find(function language(c){return typeof c==="string" && c.startsWith("language-");}):undefined;
      if(typeof lang!=="string")return;
      const html=highlightWorkFile(lang.slice(9),node.children[0].value);
      if(html){
        const template=document.createElement("template");
        template.innerHTML=html.replace(/\r/g,"&#13;");
        /** 高亮输出只使用 span 和文本；文档片段保留源码空白。 */
        function tokens(parent:ParentNode):import("hast").ElementContent[]{
          return Array.from(parent.childNodes,function token(child):import("hast").ElementContent{
            if(child instanceof Element)return {type:"element",tagName:"span",properties:{className:child.className.split(" ")},children:tokens(child)};
            return {type:"text",value:child.textContent??""};
          });
        }
        node.children=tokens(template.content);
      }
    });
  };
}
/** 流式、过程及历史正文共享同一 Markdown 样式和宿主链接入口。 */
function MessageMarkdown({paths,user=false,streaming=false,text,openLink}:{paths?:string[];user?:boolean;streaming?:boolean;text:string;openLink:OpenLink}){
  const fadeText=useWorkMarkdownFade(streaming);
  const requested=user?requestedWorkFile(text,[]):undefined;
  return <div className="work-markdown-body"><Markdown rehypePlugins={user?[readingBlocks,fadeText]:[readingBlocks,highlightFences,fadeText]} remarkPlugins={user?[remarkGfm,remarkPromptLinks,[remarkWorkFiles,requested?[requested]:[]]]:[remarkGfm,remarkWorkCitations,[remarkWorkFiles,paths??[]]]} components={{
            // 宽表在正文内部独立滚动，窄栏内仍可阅读其余段落。
            table:function table({children}){return <div className="work-markdown-table max-w-full overflow-x-auto"><table>{children}</table></div>;},
            pre:CodeBlock,span:FadingSpan,
            img:function image({alt}){return <span>{alt}</span>;},
            a:function link({children,href}){
              const file=href?fileLocation(href):undefined;
              return <button type="button" className="max-w-full break-words text-left text-accent underline" title={href}
                onContextMenu={function context(e){if(file && href){e.preventDefault();openLink(href,true);}}}
                onKeyDown={function context(e){if(file && href && (e.key==="ContextMenu" || e.shiftKey && e.key==="F10")){e.preventDefault();openLink(href,true);}}}
                onClick={function navigate(){if(href)openLink(href,false,!!requested && file?.path===requested);}}>{children}</button>;
            },
          }}>{text}</Markdown></div>;
}
/** 将耗时统一显示为整分和剩余秒。 */
function durationText(seconds:number){return Math.floor(seconds/60)+"m "+seconds%60+"s";}

/** 只在读者展开已回答记录时读取所属问题的已提交答案。 */
function AnswerDetails({label,request,load}:{label:string;request:NonNullable<WorkProcessItem["answerRequest"]>;load(id:string):Promise<string[]>}){
  const [answers,setAnswers]=useState<string[]>();
  const [error,setError]=useState("");
  /** 每题按提交顺序显示，私有记录缺失时回退到事件中的选项。 */
  async function toggle(event:import("react").SyntheticEvent<HTMLDetailsElement>){
    if(!event.currentTarget.open || answers)return;
    try{const saved=await load(request.id);setAnswers(saved.length?saved:request.labels);setError("");}
    catch(e){setError(feedback(e));}
  }
  return <details onToggle={toggle}><summary className="cursor-pointer text-xs text-muted">{label}</summary>
    {(answers??request.labels).map(function answer(text,index){return <p key={index} className="whitespace-pre-wrap">{text}</p>;})}{error && <p role="status">{error}</p>}</details>;
}

/** 压缩与实际换模使用相同的时间线分隔样式。 */
function TimelineDivider({text,pending=false}:{text:string;pending?:boolean}){
  return <div role="status" className="flex items-center gap-2 py-2 text-xs text-muted"><hr className="flex-1 border-border"/>{pending && <LoaderCircle size={14} className="motion-safe:animate-spin"/>}{text}<hr className="flex-1 border-border"/></div>;
}
/** 按共享时间线的 groupId 展开实际工具调用，保留 Web 的状态和 SVG。 */
function ProcessSteps({paths,steps,preview,running,openLink,renderPrompt,loadAnswers}:{paths?:string[];loadAnswers(id:string):Promise<string[]>;renderPrompt(item:WorkLine):import("react").ReactNode;openLink:OpenLink;steps:WorkProcessItem[];running:boolean;preview(id:string):void}){
  const [expandedCalls,setExpandedCalls]=useState<Record<string,boolean>>({});
  const groups:WorkProcessItem[][]=[];
  for(const step of steps){const last=groups.at(-1);if(step.groupId && last?.[0].groupId===step.groupId)last.push(step);else groups.push([step]);}
  function row(step:WorkProcessItem,i:number){
    const id=step.answerRequest?.id??step.prompt?.id??step.tool?.callId??i;
    return <div key={id} data-work-process={"step:"+id} className={(step.tool && ["running","completed"].includes(step.tool.state)?"work-aux text-muted hover:text-ink focus-within:text-ink ":"")+(running && step.active && !step.groupId?"relative pl-5":"")}>{running && step.active && !step.groupId && <span className="absolute left-0 top-1"><ActiveLogo/></span>}{step.answerRequest ? <AnswerDetails key={step.answerRequest.id} label={step.label} request={step.answerRequest} load={loadAnswers}/> : step.prompt ? renderPrompt(step.prompt) : step.tool ? <ToolCard autoRevealDiff={false} expandedOverride={expandedCalls[step.tool.callId]??(!!step.groupId && (step.tool.state==="failed" || !running && !step.tool.diff))} onExpandedChange={function toggle(open){const call=step.tool;if(call)setExpandedCalls(function save(previous){return {...previous,[call.callId]:open};});}} tool={step.tool} detailLines={step.detail?[step.detail]:undefined}/> : step.assistantText ? <div className="work-markdown"><MessageMarkdown paths={paths} text={step.label} openLink={openLink}/></div> : <p tabIndex={0} className="work-aux flex items-start gap-2 py-1 text-xs text-muted">{!(running && step.active && !step.groupId) && (step.approval?<Hand size={14}/>:<ThinkingIcon/>)}{step.label}</p>}
    {step.previewId && <Button size="sm" variant="ghost" onClick={function open(){preview(step.previewId!);}}>打开预览</Button>}</div>;}
  return <div className="work-process space-y-1">{groups.map(function group(items,i){return items[0].groupId ? <ProcessGroup key={items[0].groupId} items={items} running={running && items.some(function active(step){return step.active;})}>{items.map(row)}</ProcessGroup> : row(items[0],i);})}</div>;
}
/** Web 工具组的文件夹摘要及缩进，单个工具继续由 Web ToolCard 管理展开。 */
function ProcessGroup({items,children,running}:{items:WorkProcessItem[];running:boolean;children:import("react").ReactNode}){
  const [open,setOpen]=useState(false);
  const calls=items.flatMap(function tool(item){return item.tool?[item.tool]:[];});
  const activeStep=running?items.find(function active(step){return step.active;}):undefined;
  const latest=activeStep?.tool??calls.at(-1), command=calls.some(function command(t){return t.toolName==="run_command";});
  const failed=latest?.state==="failed";
  const failureLabel=failed ? (latest.toolName==="edit_file"?calls.length+" 次文件编辑失败":calls.length+" 次 "+latest.toolName+" 失败")+" · "+(workFileFailureReason(latest)??(latest.errorCode==="FILE_NOT_READ"?UNKNOWN_WORK_FILE_FAILURE:latest.errorCode??"执行失败")) : undefined;
  const label=failureLabel ?? activeStep?.label ?? (command ? "Ran commands" : latest?.resultSummary || items.at(-1)?.label || "");
  const leaving=useWorkProcessTransition(label,running);
  return <div><button type="button" data-work-process={"group:"+items[0].groupId} aria-expanded={open} className={"relative flex w-full items-center gap-2 overflow-hidden py-1 text-left text-xs text-muted hover:text-ink focus-visible:text-ink "+(failed?"text-error":running?"work-aux work-command-running":"work-aux")} onClick={function toggle(){setOpen(!open);}}>{activeStep?<ActiveLogo/>:command && <Terminal size={14} aria-hidden="true"/>}{leaving && <span aria-hidden="true" className="work-command-old motion-reduce:hidden pointer-events-none absolute inset-x-0 truncate">{leaving}</span>}<span key={label} className={"min-w-0 truncate "+(running?"work-command-new":"")}>{label}{!failed && calls.length>0 && " · "+calls.length+" 次调用"}</span><span aria-hidden="true">{open?"▾":"▸"}</span></button><div className="ml-6" hidden={!open}>{children}</div></div>;
}
/** 拖入与粘贴共用 Work 草稿支持的图片格式。 */
function supportedImage(item:{type:string}){return /^image\/(png|jpeg|gif|webp)$/.test(item.type);}
/** 本地文件与已选会话附件共用既有发送上限。 */
function exceedsImageLimit(files:File[],selected:number){
  return files.length+selected>10 || files.reduce(function bytes(total,file){return total+file.size;},0)>20*1024*1024;
}
/** 选择的图片只经过当前会话的固定上传命令。 */
async function fileImage(file:File):Promise<WorkImage>{
  const data=await new Promise<string>(function read(resolve,reject){const reader=new FileReader();reader.onload=function loaded(){resolve(String(reader.result).split(",")[1]);};reader.onerror=function failed(){reject(new Error("WORK_IMAGE_INVALID"));};reader.readAsDataURL(file);});
  return {name:file.name,mimeType:file.type,data};
}
/** 主输入与编辑重发共用编号列表的缩进、续号和退出规则。 */
function formatListKey(event:import("react").KeyboardEvent<HTMLTextAreaElement>,replace:(start:number,end:number,text:string)=>void):boolean {
  const input=event.currentTarget,value=input.value,newline=event.key==="Enter" && event.shiftKey;
    const caret=input.selectionStart;
    if(caret===input.selectionEnd && (event.key===" " || newline)){
      const lineStart=caret===0?0:value.lastIndexOf("\n",caret-1)+1;
      const lineEnd=value.indexOf("\n",caret);
      const before=value.slice(lineStart,caret);
      const after=value.slice(caret,lineEnd<0?undefined:lineEnd);
      const number=/^( *)(\d{1,9})\.[ \t]+(.*)$/.exec(before);
      if(event.key===" " && before==="1." && !after){apply(lineStart,caret,"  1. ");return true;}
      if(newline && number && !after.trim()){
        if(!number[3].trim())apply(lineStart,lineEnd<0?value.length:lineEnd,"");
        else apply(caret,lineEnd<0?value.length:lineEnd,"\n"+number[1]+(Number(number[2])+1)+". ");
        return true;
      }
    }
  return false;
  /** 拦下原生按键后只改当前输入框的选择区间。 */
  function apply(start:number,end:number,text:string){event.preventDefault();replace(start,end,text);}
}
/** 展示 Markdown、受限工具事实与所属回合的 Diff 入口。 */
function Message({ item,onFork,host,target,running,showDiff,act,openLink,editor,editButton }: {onFork?(turnId:string):void;openLink:OpenLink;editButton?:import("react").ReactNode;editor?:import("react").ReactNode; item: WorkLine;host:WorkSessionBridge;target:Target;running:boolean;showDiff(id:string):void;act(task:()=>Promise<unknown>):void }) {
  const {prompt,quotes}=item.role==="user"?replyQuoteDisplay(item.content):{prompt:item.content,quotes:[]};
  const [copyState,setCopyState]=useState("");
  const copyTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  function cleanupCopy(){return function leave(){clearTimeout(copyTimer.current);};}
  useEffect(cleanupCopy,[]);
  /** 由点击直接复制当前消息，无需读取或授权系统剪贴板。 */
  function copyReply(event:import("react").MouseEvent<HTMLButtonElement>){
    const button=event.currentTarget;
    setCopyState(copyWorkText(prompt,button)?"已复制":"复制失败");
    clearTimeout(copyTimer.current);copyTimer.current=setTimeout(function clear(){setCopyState("");},3000);
  }
  const [now,setNow]=useState(Date.now);
  /** 只让活动标题走秒，历史直接使用已持久化的起止事件。 */
  function tick(){if(!item.startedAt || item.terminal || !running)return;const id=setInterval(function clock(){setNow(Date.now());},1000);return function clear(){clearInterval(id);};}
  useEffect(tick,[item.startedAt,item.terminal,running]);

  const seconds=Math.max(0,Math.floor((item.durationMs??(now-(item.startedAt??now)))/1000));
  return <article data-message={item.id} className="group/message min-w-0 space-y-2 py-3">
    {!!item.images?.length && <div className="flex max-w-full overflow-x-auto overflow-y-hidden"><div className="ml-auto flex w-max shrink-0 gap-2">{item.images.map(function image(i){return <AttachedImage key={i.id} host={host} target={target} {...i}/>;})}</div></div>}
    {(item.role!=="user" || item.sourceThread) && <div>{item.sourceThread?<p className="text-right text-xs text-muted">Sent by Autopilot from another thread</p>:<strong>{item.role==="tool"?"工具":"Autopilot"}</strong>}{item.role==="assistant" && !(item.terminal && (item.status==="本轮已完成" || item.stopSource==="manual")) && !!item.startedAt && (item.durationMs!==undefined || !item.terminal) && <span className="ml-2 text-xs text-muted">{item.terminal?(item.stopSource==="manual"?"Stoped for ":item.status==="本轮已停止" && !item.stopSource?"":"Worked for "):""}{durationText(seconds)}</span>}</div>}
    {item.process?.length ? <ProcessSteps paths={item.markdownFiles} loadAnswers={function load(requestId){if(item.inherited)return Promise.resolve([]);return host.request({op:"questionAnswers",...target,turnId:item.turnId!,requestId});}} renderPrompt={function prompt(input){return <Message openLink={openLink} item={input} host={host} target={target} running={false} showDiff={showDiff} act={act}/>;}} openLink={openLink} running={running} steps={item.process} preview={function preview(id){act(function open(){return host.request({op:"preview",...target,id});});}}/> : !!item.steps?.length && <div className="work-chain"><ChainOfThought steps={item.steps.map(function step(message,i){return {stage:String(i),message};})}/></div>}
    <div className={item.role==="user" && item.content?"ml-auto w-fit max-w-full rounded-lg bg-selected px-4 py-2":""}>
    {!!quotes.length && <ReplyQuotes quotes={quotes}/>}
    <div data-prompt-body={item.role==="user"?"":undefined} data-work-reply={item.role==="assistant"?item.id:undefined} className={item.role==="assistant"?"work-markdown":"space-y-2 break-words [&_h1]:text-2xl [&_h2]:text-xl [&_h3]:font-semibold [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_pre]:overflow-auto [&_pre]:rounded [&_pre]:bg-bg [&_pre]:p-3 [&_td]:border [&_td]:p-1"}>
      {editor ?? (item.role==="user" && (item.filePrompt || item.fileMentions?.length || item.skillMentions?.length)
        ? <span className="whitespace-pre-wrap"><SkillText text={prompt} mentions={[...(item.skillMentions??[]),...(item.fileMentions??[]).map(function label(m){return {...m,label:m.path};})].sort(function order(a,b){return a.start-b.start;})} openLink={openLink}/></span>
        : <MessageMarkdown paths={item.markdownFiles} streaming={item.role==="assistant" && running && !item.terminal} user={item.role==="user"} text={prompt} openLink={openLink}/>)}
    </div>
    </div>{item.role==="user" && item.skillRefs?.some(function implicit(ref){return !item.skillMentions?.some(function same(m){return m.skillRef===ref;});}) && <p className="text-right text-xs text-muted">关联 Skill · {item.skillRefs.filter(function implicit(ref){return !item.skillMentions?.some(function same(m){return m.skillRef===ref;});}).join("、")}</p>}{item.role==="user" && (item.content || editButton) && editor && <div className="flex justify-end">{editButton}</div>}{item.role==="user" && (item.content || editButton) && !editor && <div className="flex justify-end items-center gap-1 text-xs text-muted opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100"><span role="status">{copyState}</span>{editButton}{item.content && <Button size="icon" variant="ghost" aria-label="复制提示词" title="复制提示词" onClick={copyReply}><Copy size={14}/></Button>}</div>}{item.status==="本轮已完成" ? <div className="flex items-center gap-2 text-xs text-muted">{item.content && <Button size="icon" variant="ghost" aria-label="复制回复" title="复制回复" onClick={copyReply}><Copy size={14}/></Button>}{item.content && onFork && item.forkTurnId && <TooltipProvider delayDuration={200}><Tooltip><TooltipTrigger asChild><Button size="icon" variant="ghost" aria-label="从此回复分叉" onClick={function fork(){onFork(item.forkTurnId!);}}><svg width="16" height="16" viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true"><path d="M1.01503 8.0001L5.6964 8.0001C6.41913 8.0001 6.78049 8.0001 7.12115 7.91951C7.4232 7.84804 7.71233 7.73014 7.97821 7.57C8.27809 7.38939 8.5364 7.13669 9.05303 6.63129L11.3281 4.40564" stroke="currentColor" />
    <path d="M1.01221 7.9999L5.6964 7.9999C6.41913 7.9999 6.78049 7.9999 7.12115 8.08049C7.4232 8.15196 7.71233 8.26986 7.97821 8.43C8.27809 8.61061 8.5364 8.86331 9.05303 9.36871L11.3281 11.5944" stroke="currentColor" />
    <circle cx="12.4502" cy="3.3079" r="1.56962" stroke="currentColor" />
    <circle cx="12.4502" cy="12.6921" r="1.56962" stroke="currentColor" />
  </svg></Button></TooltipTrigger><TooltipContent>从此回复分叉</TooltipContent></Tooltip></TooltipProvider>}<span role="status">{copyState}</span></div> : item.status && <p className="text-xs text-muted">{item.status}</p>}{item.role==="assistant" && item.turnId && item.terminal && !!item.diff?.length && <TurnEditCard frozenPatch={item.inherited?(item.frozenPatch??item.diff):undefined} key={JSON.stringify([target.workspaceId,target.sessionId,item.turnId])} host={host} target={target} turnId={item.turnId} files={item.diff} showDiff={showDiff} act={act}/>}
    {item.terminal && !!item.createdThreads?.length && <ul aria-label="本轮新建的协作会话" className="divide-y divide-border rounded-lg border border-border bg-raised">{item.createdThreads.map(function child(c){return <li key={c.id}><button className="flex w-full items-center gap-3 rounded px-3 py-2 text-left hover:bg-hover focus-visible:bg-hover" onClick={function open(){openLink("/chat?"+new URLSearchParams({mode:"work",workspaceId:target.workspaceId,sessionId:c.id}));}}><MessageCircle aria-hidden="true" size={18} className="shrink-0 text-muted"/><span className="min-w-0"><strong className="block truncate">{c.title}</strong><span className="block truncate text-xs text-muted">{c.summary}</span></span></button></li>;})}</ul>}</article>;
}

/** 草稿按精确交互 ID 重新挂载；发送后由 Core 确认当前问题和决定。 */
function InteractionForm({ item, host, target, turnId, act, busy }: { item: Interaction; host: WorkSessionBridge; target: Target; turnId: string; busy: boolean; act(task: () => Promise<unknown>): void }) {
  const [now,setNow]=useState(Date.now);
  const deadline=item.kind==="approval" && item.expiresAt?Date.parse(item.expiresAt):NaN;
  /** 每次唤醒按签发时的截止时间重新读秒。 */
  function observeDeadline(){
    if(!Number.isFinite(deadline))return;
    function tick(){setNow(Date.now());}
    const timer=setInterval(tick,500);
    window.addEventListener("focus",tick);
    return function clear(){clearInterval(timer);window.removeEventListener("focus",tick);};
  }
  useEffect(observeDeadline,[deadline]);
  const left=Math.ceil((deadline-now)/1000);
  if(item.kind==="expired")return <section><h3 className="flex items-center gap-2"><Hand size={16}/>工具需要审批 · 已过期</h3>{item.reissue && <Button disabled={busy} onClick={function reissue(){act(function resume(){return host.request({op:"retry",...target,turnId,interactionId:item.id});});}}>重新发起审批</Button>}</section>;
  if (item.kind === "retry") return <Button disabled={busy} onClick={function retry() { act(function resume() { return host.request({ op: "retry", ...target, turnId, interactionId: item.id }); }); }}>重试继续执行</Button>;
  if (item.kind === "approval") return <section aria-label="工具审批" className="space-y-3 rounded-lg border border-warning/50 bg-surface p-4"><h3 className="flex items-center gap-2 font-semibold text-warning"><Hand size={16}/>工具需要审批{left<=0?" · 已过期":left<=300?" · 剩余 "+String(Math.floor(left/60)).padStart(2,"0")+":"+String(left%60).padStart(2,"0"):""}</h3>{item.fields?.length ? <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded bg-bg px-3 py-2 text-sm">{item.fields.map(function field(f){return <div key={f.name} className="contents"><dt className="text-muted">{f.name}</dt><dd className="min-w-0 whitespace-pre-wrap break-words">{f.name==="预览" && item.fields?.some(function command(f){return f.name==="工具" && f.value==="run_command";})?<details><summary>{f.value.length>80?f.value.slice(0,80)+"…":f.value} · 展开命令</summary><pre className="whitespace-pre-wrap break-all">{f.value}</pre></details>:f.value}</dd></div>;})}</dl> : <p className="whitespace-pre-wrap break-words">{item.label}</p>}{!item.projectBuild && item.fields?.some(function command(f){return f.name==="工具" && f.value==="run_command";}) && <p className="text-sm text-muted">{item.decisions.some(function persistent(d){return d==="allow_session" || d==="allow_workspace";})?"可记住相同命令，范围为"+item.decisions.filter(function scope(d){return d==="allow_session" || d==="allow_workspace";}).map(function label(d){return d==="allow_session"?"本会话":"此工作区";}).join("或")+"。":item.fields.some(function unknown(f){return f.name==="原因" && f.value.includes("不在已识别的风险分类");})?"这条脚本的操作范围未能确认，仅允许本次运行。":"此操作仅允许本次运行，下次需要重新审批。"}</p>}<div className="flex flex-wrap gap-2">{item.decisions.map(function choice(decision) { return <Button key={decision} size="sm" variant={decision==="allow_once"?"default":decision==="deny"?"destructive":"outline"} disabled={busy || left<=0} onClick={function submit() { act(function approve() { return host.request({ op: "approve", ...target, turnId, interactionId: item.id, decision }); }); }}>{item.projectBuild && decision==="allow_workspace"?"记住此项目的这条构建":item.fields?.some(function command(f){return f.name==="工具" && f.value==="run_command";}) && (decision==="allow_session" || decision==="allow_workspace")?decisions[decision]+"相同命令":decisions[decision]}</Button>; })}</div></section>;
  return <div className="work-question"><AskUserQuestionCard allowSupplement key={item.id} question={{requestId:item.id,turnId,questions:item.questions}} disabled={busy}
    onSubmit={async function submit(answers){try{await host.request({op:"answer",...target,turnId,interactionId:item.id,answers});}catch(error){throw new Error(feedback(error));}}}
    onCancel={function cancel(){act(function stop(){return host.request({op:"stop",...target,turnId,question:true});});}}/></div>;
}

/** 当前可见页面订阅一个聊天，迟到响应由 effect 生命周期丢弃。 */
type DiffMemory=Map<string,{scope:GitScope|"Last Turn";turn:string}>;
function WorkPage({host,drafts,diffMemory,openedFiles,sidebar,changes,active,compact,defaultDelivery,panelOpen,changesVisible}:{changesVisible:boolean;panelOpen:boolean;host:WorkSessionBridge;drafts:Map<string,WorkDraft>;diffMemory:DiffMemory;openedFiles:Set<string>;sidebar?:HTMLElement;changes?:HTMLElement;active:boolean;compact:boolean;defaultDelivery:"steer"|"queue"}) {
  const [folders,setFolders] = useState<WorkFolder[]>([]);
  const [folder,setFolder] = useState("");

  const [session,setSession] = useState("");
  const [readFailed,setReadFailed]=useState(false);
  const [view,setView] = useState<WorkView>();
  const [mentions,setMentions]=useState<DraftMention[]>([]);
  const [quotes,setQuotes]=useState<ReplyQuote[]>([]);
  const [quoteSelection,setQuoteSelection]=useState<{messageId:string;text:string;x:number;y:number;below:boolean}>();
  const quoteMenu=useRef<HTMLButtonElement>(null);
  const skillMentions=mentions.filter(function skill(m):m is WorkSkillMention{return "skillRef" in m;});
  const fileMentions=mentions.flatMap(function file(m){return "path" in m?[{path:m.path,start:m.start}]:[];});
  const cursor=useRef({start:0,end:0});
  const [composing,setComposing]=useState(false);
  const mirror=useRef<HTMLDivElement>(null);
  const [draft,setDraft] = useState("");
  const [pinned,setPinned]=useState<string[]>(),[showSkills,setShowSkills]=useState(false);
  const [selected,setSelected]=useState<string[]>([]),[files,setFiles]=useState<File[]>([]);
  const [editDelivery,setDelivery]=useState<"steer"|"queue">(),[skills,setSkills]=useState<WorkResults["skills"]>([]);
  
  const [editing,setEditing]=useState<{id:string;text:string;width:number;height:number}>();
  const [jobs,setJobs]=useState<WorkResults["jobs"]>([]),[inputs,setInputs]=useState<WorkResults["inputs"]>([]);
  const [scope,setScope]=useState<GitScope|"Last Turn">(),[diffId,setDiffId]=useState(""),[branch,setBranch]=useState<BranchDiff>();
  const [turnPatch,setTurnPatch]=useState<{key:string;files:WorkResults["turnDiff"];failed?:boolean}>();
  const [slash,setSlash]=useState<{start:number;end:number;query:string;skillsOnly?:boolean}>();
  const [skillIndex,setSkillIndex]=useState(0);
  const [skillError,setSkillError]=useState(false);
  const [skillsReady,setSkillsReady]=useState(false);
  const filePicker=useRef<HTMLInputElement>(null);
  const [picker,setPicker]=useState<"model"|"effort"|"permission">();
  const [usageOpen,setUsageOpen]=useState(false);
  const usagePanel=useRef<HTMLDivElement>(null), usageTrigger=useRef<HTMLButtonElement>(null);
  /** 面板关闭后恢复输入焦点，保留正在编辑的文本。 */
  function closeUsage(){setUsageOpen(false);composer.current?.focus();}
  /** 只在面板打开时监听外部点击和 Esc。 */
  function observeUsage(){
    if(!usageOpen)return;
    function outside(e:PointerEvent){if(!e.composedPath().includes(usagePanel.current!) && !e.composedPath().includes(usageTrigger.current!))closeUsage();}
    function escape(e:KeyboardEvent){if(e.key==="Escape"){e.preventDefault();closeUsage();}}
    document.addEventListener("pointerdown",outside);document.addEventListener("keydown",escape);
    return function cleanup(){document.removeEventListener("pointerdown",outside);document.removeEventListener("keydown",escape);};
  }
  useEffect(observeUsage,[usageOpen]);
  const [compacting,setCompacting]=useState<{turnId:string;count:number}>();
  const [commandResult,setCommandResult]=useState("");
  const [branchFailed,setBranchFailed]=useState(false),[branchAttempt,retryBranch]=useState(0);
  const [toolsFailed,setToolsFailed]=useState(false),[effortFailed,setEffortFailed]=useState(false);
  const [initFailed,setInitFailed]=useState(false),[initAttempt,retryInit]=useState(0);
  const [foldersFailed,setFoldersFailed]=useState(false),[browserFailed,setBrowserFailed]=useState(false);
  const [browserAttempt,retryBrowser]=useState(0),[effortAttempt,retryEffort]=useState(0);
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const delivery=editDelivery ?? defaultDelivery;
  const [effortSaving,setEffortSaving]=useState(false);
  const [effort,setEffort]=useState<WorkResults["effort"]>();
  const composer=useRef<HTMLTextAreaElement>(null), timeline=useRef<HTMLDivElement>(null);
  const measuredTop=useRef<number>(undefined);
  const reading=useRef<ReadingAnchor>(undefined);
  const userScrollUntil=useRef(0);
  const scrollTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const follow=useRef(true), focusNew=useRef(false);
  const [atEnd,setAtEnd]=useState(true);
  /** 只在当前读者停在末尾时跟随输出。 */
  function followOutput(){
    if(active && focusNew.current && composer.current){composer.current.focus();focusNew.current=false;}}
  useEffect(followOutput,[view,active]);
  /** 以视口顶端的实际段落或工具行为锚，保留它在视口中的像素偏移。 */
  function captureReading(node:HTMLDivElement){
    const top=node.getBoundingClientRect().top;
    let picked:HTMLElement|undefined,offset=Infinity;
    for(const el of node.querySelectorAll<HTMLElement>("[data-message],[data-work-process],[data-work-reading]")){
      const rect=el.getBoundingClientRect(),next=rect.top-top;
      if(!rect.height || rect.bottom<=top)continue;
      if(!picked || (next<=0?offset>0 || next>=offset:offset>0 && next<=offset)){picked=el;offset=next;}
    }
    const message=picked?.closest<HTMLElement>("[data-message]");
    const process=picked?.closest<HTMLElement>("[data-work-process]");
    reading.current=picked?{node:picked,message:message?.dataset.message,process:process?.dataset.workProcess,block:picked.dataset.workReading,offset}:undefined;
  }
  /** 真实输入才允许更新跟随状态并点亮滚动条。 */
  function markScrollInput(){userScrollUntil.current=performance.now()+700;}
  /** 记录惯性、键盘和滚动条拖动产生的滚动，忽略界面自身的校正。 */
  function trackTimelineScroll(event:import("react").UIEvent<HTMLDivElement>){
    if(event.target!==event.currentTarget)return;
    const node=event.currentTarget;
    if(node.scrollTop===measuredTop.current || performance.now()>userScrollUntil.current)return;
    measuredTop.current=node.scrollTop;
    follow.current=node.scrollHeight-node.scrollTop-node.clientHeight<=2;
    setAtEnd(follow.current);
    if(follow.current)reading.current=undefined;else captureReading(node);
    node.dataset.scrolling="true";
    clearTimeout(scrollTimer.current);
    scrollTimer.current=setTimeout(function fade(){delete node.dataset.scrolling;},700);
  }
  /** 同步锚点和贴底位置，在浏览器绘制前抵消内容和视口的尺寸变化。 */
  function alignTimeline(){
    const node=timeline.current;
    if(!active || !node)return;
    if(follow.current)node.scrollTop=node.scrollHeight;
    else if(reading.current){
      const anchor=reading.current;
      if(!node.contains(anchor.node) || !anchor.node.getClientRects().length){
        const message=anchor.message?node.querySelector<HTMLElement>('[data-message="'+CSS.escape(anchor.message)+'"]'):undefined;
        const scope=anchor.process?message?.querySelector<HTMLElement>('[data-work-process="'+CSS.escape(anchor.process)+'"]'):message;
        const block=anchor.block?scope?.querySelector<HTMLElement>('[data-work-reading="'+CSS.escape(anchor.block)+'"]'):scope;
        if(block?.getClientRects().length)anchor.node=block;
        else{captureReading(node);measuredTop.current=node.scrollTop;return;}
      }
      const drift=anchor.node.getBoundingClientRect().top-node.getBoundingClientRect().top-anchor.offset;
      if(Math.abs(drift)>=1)node.scrollTop+=drift;
    }
    measuredTop.current=node.scrollTop;
  }
  /** 图片、工具组和输入区可能独立于快照改变尺寸。 */
  function observeHeight(){
    const node=timeline.current;
    if(!active || !node)return;
    const observer=new ResizeObserver(alignTimeline);
    observer.observe(node);
    if(node.firstElementChild)observer.observe(node.firstElementChild);
    return function leave(){observer.disconnect();clearTimeout(scrollTimer.current);delete node.dataset.scrolling;userScrollUntil.current=0;measuredTop.current=undefined;};
  }
  useLayoutEffect(observeHeight,[active,session,!!view]);
  useLayoutEffect(alignTimeline);
  const pending = useRef(false);
  const navigation = useRef(0);
  const forkIntent=useRef<{key:string;id:string}|undefined>(undefined);
  const [chosen,setChosen]=useState<{id:string;name:string}[]>([]);
  function forkReply(turnId:string){
    void act(async function fork(){
      const generation=navigation.current,key=JSON.stringify([folder,session,turnId]);
      if(forkIntent.current?.key!==key)forkIntent.current={key,id:crypto.randomUUID()};
      const result=await host.request({op:"forkSession",...target,turnId,requestId:forkIntent.current.id});
      forkIntent.current=undefined;
      await refreshFolders();
      if(generation===navigation.current){focusNew.current=true;select(folder,result.sessionId);window.dispatchEvent(new Event("work-resume"));}
    });
  }
  const [revision,refresh] = useState(0);
  const request=useRef<WorkDraft["request"]>(undefined);
  const draftKey=JSON.stringify([folder,session]);
  /** 只缓存已挂载页面的输入快照，File 保持原对象，不写磁盘。 */
  function cacheDraft(){if(!session)return;if(chosen.length || draft || mentions.length || files.length || quotes.length || selected.length || pinned || editDelivery || request.current)drafts.set(draftKey,{text:draft,mentions,files,chosen,quotes,selected,pinned,delivery:editDelivery,request:request.current});else drafts.delete(draftKey);}
  useLayoutEffect(cacheDraft,[drafts,draftKey,draft,mentions,files,chosen,quotes,selected,pinned,editDelivery]);
  const target = { workspaceId: folder, sessionId: session };
  const currentTarget=useRef(target);currentTarget.current=target;
  /** 删除确认期间可以离开原会话，只清理仍指向已删除对象的选中状态。 */
  function deleted(id:string,chat?:string){
    for(const key of drafts.keys()){const [workspaceId,sessionId]=JSON.parse(key);if(id===workspaceId && (!chat || sessionId===chat))drafts.delete(key);}
    if(currentTarget.current.workspaceId===id && (!chat || currentTarget.current.sessionId===chat))select(chat?id:"");
  }

  /** 原生面板绑定当前可见工作区，卸载时退回外壳原工作区。 */
  const panelKey=workPanelKey(folder,session);
  const pendingPanel=useRef(""),boundPanel=useRef("");
  function rememberChanges(){if(scope && folder)diffMemory.set(panelKey,{scope,turn:diffId});}
  useLayoutEffect(rememberChanges,[panelKey,scope,diffId,diffMemory,folder]);
  function bindBrowser(){if(!active)return;let listening=true;
    function openBranch(e:Event){if((e as CustomEvent<string>).detail!=="work:"+panelKey)return;setError("");setScope(function restore(scope){return scope??"Branch";});}
    window.addEventListener("work-open-diff",openBranch);if(folder)void host.request({op:"selectBrowser",workspaceId:folder,...(session?{sessionId:session}:{})}).then(function ready(){if(listening){setBrowserFailed(false);boundPanel.current=panelKey;window.dispatchEvent(new CustomEvent("work-browser-scope",{detail:panelKey}));if(pendingPanel.current===panelKey)requestAnimationFrame(function restore(){if(listening){pendingPanel.current="";window.dispatchEvent(new CustomEvent("work-show-changes",{detail:panelKey}));}});}},function failed(e){if(listening)setBrowserFailed(true);});
    return function leave(){listening=false;boundPanel.current="";window.removeEventListener("work-open-diff",openBranch);window.dispatchEvent(new CustomEvent("work-browser-scope",{detail:""}));void host.request({op:"leaveBrowser"}).catch(function closed(){});};}
  useEffect(bindBrowser,[host,folder,session,active,browserAttempt]);
  const [dragging,setDragging]=useState(false);
  const dragOwner=useRef<string | null>(null);
  const imageDraft=useRef({files,selected:chosen.length});
  imageDraft.current={files,selected:chosen.length};
  const canDrop=active && !!session && !!view && !view.blocked && !busy;
  /** 只在当前窗口接收外部文件，内部元素拖动和普通文本由原控件处理。 */
  function watchDrop(){
    let internal=false;
    /** 记录手势起始会话；跨会话的旧手势一直失效到离开或松手。 */
    function hover(e:DragEvent){
      const data=e.dataTransfer;
      if(!canDrop || internal || !data?.types.includes("Files"))return;
      e.preventDefault();
      const supported=Array.from(data.items).some(function image(item){return item.kind==="file" && supportedImage(item);});
      dragOwner.current??=panelKey;
      const accepted=dragOwner.current===panelKey && supported;
      data.dropEffect=accepted?"copy":"none";
      setDragging(accepted);
    }
    /** 松手时只追加一次真实 File，余下的发送校验沿用现有流程。 */
    function drop(e:DragEvent){
      const data=e.dataTransfer;
      if(canDrop && !internal && data?.types.includes("Files")){
        e.preventDefault();
        if(dragOwner.current===panelKey){
          const added=Array.from(data.files).filter(supportedImage);
          if(added.length){
            const next=[...imageDraft.current.files,...added];
            if(exceedsImageLimit(next,imageDraft.current.selected))setError(feedback("WORK_IMAGE_LIMIT"));
            else setFiles(next);
          }
        }
      }
      clear();
    }
    /** 释放蒙版以及手势归属。 */
    function clear(){internal=false;dragOwner.current=null;setDragging(false);}
    /** Chromium 离开窗口时没有下一个事件目标。 */
    function leave(e:DragEvent){if(!e.relatedTarget)clear();}
    /** 原生取消和窗口失焦都应撤掉提示。 */
    function cancel(e:KeyboardEvent){if(e.key==="Escape")clear();}
    /** 窗口内的拖动不作为外部图片处理。 */
    function start(){internal=true;}
    window.addEventListener("dragstart",start,true);
    window.addEventListener("dragenter",hover,true);
    window.addEventListener("dragover",hover,true);
    window.addEventListener("drop",drop,true);
    window.addEventListener("dragleave",leave,true);
    window.addEventListener("dragend",clear,true);
    window.addEventListener("blur",clear);
    window.addEventListener("keydown",cancel,true);
    return function cleanup(){
      window.removeEventListener("dragstart",start,true);
      window.removeEventListener("dragenter",hover,true);
      window.removeEventListener("dragover",hover,true);
      window.removeEventListener("drop",drop,true);
      window.removeEventListener("dragleave",leave,true);
      window.removeEventListener("dragend",clear,true);
      window.removeEventListener("blur",clear);
      window.removeEventListener("keydown",cancel,true);
      if(dragOwner.current!==null)dragOwner.current="";
      setDragging(false);
    };
  }
  useLayoutEffect(watchDrop,[canDrop,panelKey]);
  /** 后台任务和投递回执可在没有流式正文时变化。 */
  function observeTools(){if(!session || !active)return;let listening=true,timer:ReturnType<typeof setTimeout>;
    async function poll(){try{const [j,i]=await Promise.all([host.request({op:"jobs",...target}),host.request({op:"inputs",...target})]);if(listening){setToolsFailed(false);setJobs(j);setInputs(i);}}catch(e){if(listening)setToolsFailed(true);}finally{if(listening)timer=setTimeout(poll,1500);}}
    void poll();return function leave(){listening=false;clearTimeout(timer);};}
  useEffect(observeTools,[host,folder,session,revision,active]);
  /** 每次打开 Branch 按当前工作树独立读取，忽略已切走目标的结果。 */
  function loadBranch(){if((!scope || scope==="Last Turn")||!folder||!active||changes && !changesVisible)return;const requestId=crypto.randomUUID();let listening=true;setBranch(undefined);setBranchFailed(false);
    void host.request({op:"branch",workspaceId:folder,requestId,comparison:{scope}}).then(function loaded(b){if(listening)setBranch(b);},function failed(e){if(listening)setBranchFailed(true);});
    return function leave(){listening=false;cancelBranch(requestId);};}
  useEffect(loadBranch,[host,folder,session,scope,branchAttempt,changes,changesVisible,active]);
  /** 取消当前读取身份，旧面板的回收不会停止新订阅。 */
  function cancelBranch(requestId:string){void host.request({op:"cancelBranch",workspaceId:folder,requestId}).catch(function closed(){});}
  /** 会话相对地址先按宿主受信目录和会话名单核验，其余链接沿用当前会话的预览。 */
  function openLink(url:string,reveal=false,resolve=false){
    const file=fileLocation(url);
    if(file){
      if(reveal || !workFileKind(file.path))void act(function locate(){return host.request({op:"revealFile",...target,path:file.path});});
      else window.dispatchEvent(new CustomEvent("work-show-file",{detail:{scope:panelKey,...file,resolve}}));
      return;
    }
    void act(async function navigate(){
      if(!url.startsWith("/chat?"))return host.request({op:"openLink",...target,url});
      const params=new URLSearchParams(url.slice(6));
      if(params.get("mode")!=="work")return host.request({op:"openLink",...target,url});
      const generation=navigation.current;
      const id=params.get("workspaceId"),chat=params.get("sessionId");
      if(!id || !chat || !(await refreshFolders()).some(function same(f){return f.workspaceId===id;}))throw new Error("WORK_LINK_MISSING");
      const chats=await host.request({op:"chats",workspaceId:id});
      if(!chats.some(function same(c){return c.id===chat;}))throw new Error("WORK_LINK_MISSING");
      if(navigation.current===generation)select(id,chat);
    });
  }
  function showDiff(id:string){pendingPanel.current=boundPanel.current===panelKey?"":panelKey;setDiffId(id);setScope("Last Turn");if(changes)window.dispatchEvent(new CustomEvent("work-show-changes",{detail:panelKey}));}
  /** 目录折叠或未选聊天时仍列出本机等待审批的目标，返回 Work 即重新读取。 */
  const folderRequest=useRef(0);
  /** 仅最新一次目录快照可刷新列表，删除确认之前的轮询不能覆盖新结果。 */
  async function refreshFolders(){
    const token=++folderRequest.current;
    let list:WorkResults["folders"];
    try{list=await host.request({op:"folders"});}
    catch(e){if(token===folderRequest.current)setFoldersFailed(true);throw e;}
    if(token===folderRequest.current){setFoldersFailed(false);setFolders(list);}
    return list;
  }
  function observeApprovals(){let active=true;let timer:ReturnType<typeof setTimeout>;
    async function poll(){try{await refreshFolders();}catch{/* 目录错误由 refreshFolders 定位。 */}finally{if(active)timer=setTimeout(poll,1200);}}
    const release=host.observeFolders?.(function changed(){void refreshFolders().catch(function failed(){});});
    void poll();return function leave(){active=false;release?.();clearTimeout(timer);};}
  useEffect(observeApprovals,[host]);
  /** 只有仍存在的文件夹与聊天可从上次选择恢复。 */
  function initialize() {
    let active = true;
    const generation = navigation.current;
    async function load() {
      const list=await refreshFolders();
      if(!active || generation!==navigation.current)return;
      setInitFailed(false);const last = localStorage.getItem(lastKey);
      if (!last) return;
      const saved = JSON.parse(last) as Target;
      if (list.some(function match(f) { return f.workspaceId === saved.workspaceId; })) {
        const items = await host.request({ op: "chats", workspaceId: saved.workspaceId });
        if (active && generation === navigation.current && items.some(function match(s) { return s.id === saved.sessionId; })) select(saved.workspaceId, saved.sessionId);
      }
    }
    void load().catch(function failed(e) { if (active && generation===navigation.current) setInitFailed(true); });
    return function leave() { active = false; };
  }
  useEffect(initialize,[host,initAttempt]);
  /** 切换目标先清空旧草稿和旧交互，直接加载所属会话。 */
  function select(id: string, chat = "") {
    if(id===folder && chat===session)return;
    const saved=drafts.get(JSON.stringify([id,chat]));
    setChosen(saved?.chosen??[]);
    pendingPanel.current="";const preferences=diffMemory.get(workPanelKey(id,chat));
    setInitFailed(false);setToolsFailed(false);setEffortFailed(false);setBrowserFailed(false);setEditing(undefined);setReadFailed(false);reading.current=undefined;follow.current=true;setAtEnd(true);setDelivery(saved?.delivery);setEffort(undefined);setEffortSaving(false);request.current=saved?.request;navigation.current++;setPinned(saved?.pinned);setShowSkills(false);setSlash(undefined);setComposing(false);setSkillsReady(false);setSelected(saved?.selected??[]);setSkills([]);setFiles(saved?.files??[]);setJobs([]);setInputs([]);setBranch(undefined);setScope(preferences?.scope);setDiffId(preferences?.turn??"");
    setCompacting(undefined);setUsageOpen(false);setPicker(undefined);setCommandResult("");setFolder(id); setSession(chat); setView(undefined); setDraft(saved?.text??"");setMentions(saved?.mentions??[]);setQuotes(saved?.quotes??[]);setQuoteSelection(undefined);cursor.current={start:saved?.text.length??0,end:saved?.text.length??0}; setError("");
    if (chat) localStorage.setItem(lastKey, JSON.stringify({ workspaceId: id, sessionId: chat }));
    else localStorage.removeItem(lastKey);
  }
  /** 按当前会话读取下一轮默认强度，离开后丢弃旧回执。 */
  function loadEffort(){
    if(!session || !active || !sidebar)return;
    let current=true;const generation=navigation.current;
    void host.request({op:"effort",...target}).then(function read(result){if(current && generation===navigation.current){setEffortFailed(false);setEffort(result);}},function failed(){if(current)setEffortFailed(true);});
    return function leave(){current=false;};
  }
  useEffect(loadEffort,[host,folder,session,revision,active,sidebar,effortAttempt,view?.turn?.id,view?.turn?.running]);
  /** 写回绑定提交时的目标，切换会话后忽略成功与失败的旧回执。 */
  async function saveSetting(value:string,model=false){
    const generation=navigation.current;
    setEffortSaving(true);
    try{const option=model ? effort?.models?.find(function match(m){return JSON.stringify([m.provider,m.modelId])===value;}) : undefined;
      if(model && !option)return;
      const result=option ? await host.request({op:"setModel",...target,provider:option.provider,modelId:option.modelId}) : await host.request({op:"setEffort",...target,effort:value});if(generation===navigation.current)setEffort(result);}
    catch(e){if(generation===navigation.current)setError(feedback(e));}
    finally{if(generation===navigation.current)setEffortSaving(false);}
  }
  const refreshView=useRef<()=>void>(undefined);
  /** 合并密集文本更新，同一个观察者始终最多一个读取在途。 */
  function observe() {
    if (!folder || !session || !active) return;
    let listening = true, reading = false, dirty = false;
    async function read() {
      dirty = true;
      if (reading) return;
      reading = true;
      try {
        while (dirty && listening) {
          dirty = false;
          const next = await host.request({ op: "open", workspaceId: folder, sessionId: session });
          if (listening) {
            setReadFailed(false);
            setView(function keepTodo(previous){
              const id=next.turn?.id??next.checkpointTurnId;
              if(!id || id!==(previous?.turn?.id??previous?.checkpointTurnId))return next;
              const current=next.turn?.line??next.messages.find(function turn(m){return m.role==="assistant" && m.turnId===id;});
              const prior=previous?.turn?.line??previous?.messages.find(function turn(m){return m.role==="assistant" && m.turnId===id;});
              if(!current || current.todo || !prior?.todo)return next;
              const line={...current,todo:prior.todo};
              return next.turn?{...next,turn:{...next.turn,line}}:{...next,messages:next.messages.map(function restore(m){return m===current?line:m;})};
            });
            setError(function resolved(message){if(!next.turn && message===feedback("WORK_STOP_PENDING"))return "";if(next.turn?.running && message===feedback("WORK_RESULT_UNCONFIRMED"))return "";return message;});

          }
        }
      } catch (e) { if (listening) { setReadFailed(true); } }
      finally { reading = false; }
    }
    const dispose = host.observe(folder,session,function update() { void read(); });
    function sync(){void read();}
    window.addEventListener("focus",sync);
    refreshView.current=read;
    void read();
    return function leave() { listening = false; refreshView.current=undefined;window.removeEventListener("focus",sync); dispose(); };
  }
  useEffect(observe,[host,folder,session,active]);
  /** 刷新当前会话内容时保持同一会话观察和文件授权。 */
  function reloadView(){refreshView.current?.();}
  useEffect(reloadView,[revision]);
  /** 单击期间禁用重复提交，失败保留草稿、目录及可重试身份。 */
  async function act(task: () => Promise<unknown>) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    const generation=navigation.current;
    try { await task(); } catch (e) { if(generation===navigation.current)setError(feedback(e)); }
    finally { pending.current = false; setBusy(false); refresh(function next(n) { return n+1; }); }
  }
  /** 新建成功后才切换目标，取消保留原会话。 */
  async function createChat(projectId=folder){
    const id=projectId || (await host.request({op:"pick"}))?.workspaceId;
    if(!id)return;
    const chat=await host.request({op:"create",workspaceId:id});
    await refreshFolders();focusNew.current=true;select(id,chat.id);
    window.dispatchEvent(new Event("work-resume"));
  }
  /** Chromium 在开放的 ShadowRoot 内给出真实选区端点，正文以原生选中文本保留跨段换行。 */
  function readQuoteSelection(){
    const viewport=timeline.current;
    const root=viewport?.getRootNode();
    const selection=window.getSelection();
    const [part]=selection?.getComposedRanges(root instanceof ShadowRoot?{shadowRoots:[root]}:undefined)??[];
    const start=part?.startContainer;
    const body=(start instanceof Element?start:start?.parentElement)?.closest<HTMLElement>("[data-work-reply]");
    const messageId=body?.dataset.workReply;
    const text=selection?.toString();
    if(pending.current || view?.blocked || !viewport || !part || part.collapsed || !body || !messageId ||
      !viewport.contains(body) || !body.contains(part.endContainer) || !text?.trim()){
      setQuoteSelection(undefined);return;
    }
    const range=document.createRange();
    range.setStart(part.startContainer,part.startOffset);
    range.setEnd(part.endContainer,part.endOffset);
    const bounds=viewport.getBoundingClientRect();
    const rect=Array.from(range.getClientRects()).find(function visible(r){return r.width>0 && r.bottom>bounds.top && r.top<bounds.bottom;});
    if(!rect){setQuoteSelection(undefined);return;}
    const below=rect.top-bounds.top<36 && rect.bottom+36<bounds.bottom;
    setQuoteSelection({messageId,text,x:Math.max(bounds.left+58,Math.min(bounds.right-58,(rect.left+rect.right)/2)),y:below?rect.bottom+4:Math.max(bounds.top+34,rect.top-4),below});
  }
  /** 点到菜单之外或离开原视图时关闭，点击菜单本身仍可提交冻结选区。 */
  function observeQuoteMenu(){
    if(!quoteSelection)return;
    if(!active){setQuoteSelection(undefined);return;}
    function dismiss(){setQuoteSelection(undefined);}
    function outside(e:PointerEvent){if(!e.composedPath().includes(quoteMenu.current!))dismiss();}
    function escape(e:KeyboardEvent){if(e.key==="Escape")dismiss();}
    window.addEventListener("pointerdown",outside,true);
    window.addEventListener("keydown",escape);
    window.addEventListener("resize",dismiss);
    return function cleanup(){window.removeEventListener("pointerdown",outside,true);window.removeEventListener("keydown",escape);window.removeEventListener("resize",dismiss);};
  }
  useEffect(observeQuoteMenu,[active,quoteSelection]);
  /** 只把当前会话的冻结摘录加入草稿，随后恢复输入光标。 */
  function addQuote(){
    if(pending.current || !quoteSelection)return;
    const {messageId,text}=quoteSelection;
    const id=crypto.randomUUID();
    setQuotes(function append(rows){return [...rows,{id,messageId,text}];});
    setQuoteSelection(undefined);
    window.getSelection()?.removeAllRanges();
    composer.current?.focus();
  }
  /** 同一未确认文本重试沿用请求身份，避免重复 Turn。 */
  async function send() {
    if(exceedsImageLimit(files,chosen.length))throw new Error("WORK_IMAGE_LIMIT");
    const requested=!files.length && !selected.length && !skillMentions.length && requestedWorkFile(draft,fileMentions);
    if(requested)window.dispatchEvent(new CustomEvent("work-show-file",{detail:{scope:panelKey,path:requested,resolve:true}}));
    const signature=JSON.stringify([draft,chosen,files.map(function file(f){return [f.name,f.size,f.lastModified];}),selected,mentions,pinned,quotes]);
    if (request.current?.content !== signature || request.current.session !== session) request.current = { content: signature, session, delivery,turnId:activeTurn?.id,id: crypto.randomUUID() };
    const frozen=request.current;
    cacheDraft();
    const images=await Promise.all(files.map(fileImage));
    const payload={...target,content:quotePrompt(draft,quotes),requestId:frozen.id,images,...(chosen.length?{attachmentIds:chosen.map(function ref(i){return i.id;})}:{}),pinned:pinned??view?.pinnedSkills??[],skills:[...new Set([...selected,...skillMentions.map(function ref(m){return m.skillRef;})])],skillMentions,...(fileMentions.length?{fileMentions}:{})};
    const notices=frozen.turnId?await host.request({op:"deliver",...payload,turnId:frozen.turnId,delivery:frozen.delivery}):await host.request({op:"send",...payload});
    if(notices?.length && currentTarget.current.workspaceId===folder && currentTarget.current.sessionId===session)setCommandResult(notices.join("\n"));
    clearSentDraft(frozen.id);
  }
  /** 只清除宿主已确认、内容和请求身份仍匹配的草稿。 */
  function clearSentDraft(id:string){
    const stored=drafts.get(draftKey);
    if(stored?.request?.id!==id || stored.text!==draft || stored.files!==files || stored.mentions!==mentions || stored.quotes!==quotes || stored.selected!==selected || stored.pinned!==pinned || stored.delivery!==editDelivery)return;
    drafts.delete(draftKey);
    if(currentTarget.current.workspaceId!==folder || currentTarget.current.sessionId!==session)return;
    setDelivery(undefined);setSlash(undefined);setChosen([]);setFiles([]);setSelected([]);
    request.current = undefined; setDraft("");setMentions([]);setQuotes([]);cursor.current={start:0,end:0};
  }
  const activeTurn=view?.turn && (view.turn.running || view.turn.interaction) ? view.turn : undefined;
  const hasInput=!!(draft.trim() || chosen.length || files.length || quotes.length);
  const stopPrimary=!!activeTurn && (!hasInput || activeTurn.interaction?.kind==="question");
  const currentPins=pinned??view?.pinnedSkills??[];
  const skillRefs=[...new Set([...currentPins,...selected,...skillMentions.map(function ref(m){return m.skillRef;})])];
  const skillMatches=skills.filter(function match(skill){
    const query=slash?.query.toLowerCase()??"";
    return [skill.displayName,skill.qualifiedName].some(function includes(name){return name.toLowerCase().includes(query);});
  });
  const commandMatches=slash?.start===0 && !slash.skillsOnly && !mentions.some(function leading(m){return m.start===0;}) ? WORK_SLASH_COMMANDS.filter(function match(c){return c.name.startsWith("/"+slash.query);}) : [];
  const matches=[...commandMatches.map(function command(c){return {name:c.name,label:"命令 · "+c.usage,command:true};}),...skillMatches.map(function skill(s){return {name:s.qualifiedName,label:"Skill · /"+s.displayName,command:false};})];
  /** 在当前会话执行 CLI 意图；权限只走原宿主确认入口。 */
  async function executeCommand(text:string,fromMenu=false){
    const generation=navigation.current;
    if(text==="/sessions" || text==="/history"){
      if(text==="/sessions")window.dispatchEvent(new Event("work-expand"));
      else {
        setExpandedTasks(Object.fromEntries((view?.messages??[]).filter(function task(m){return !!m.taskChain;}).map(function entry(m){return [session+":"+m.turnId,true];})));
        if(timeline.current){follow.current=false;timeline.current.scrollTop=0;}
      }
      setDraft("");setCommandResult("");setSlash(undefined);return;
    }
    const parsed=parseSlashAction(text);
    if(parsed.kind!=="action"){setCommandResult(parsed.message);return;}
    const a=parsed.action;
    if(a.type!=="submit_prompt" && (fromMenu || draft.trim()===text.trim())){setDraft("");setMentions([]);}
    setSlash(undefined);setCommandResult("");
    let message="";
    switch(a.type){
      case "compact":
        if(activeTurn)message="回合仍在运行或等待交互，请等待结束或中断后再压缩。";
        else if(!view?.checkpointTurnId)message="已跳过：没有可压缩的历史。";
        else{
          const turnId=view.checkpointTurnId;
          const count=view.messages.find(function match(m){return m.role==="assistant" && m.turnId===turnId;})?.compactSequences?.length??0;
          setCompacting({turnId,count});
          try{
            const result=await host.request({op:"compact",...target,turnId});
            message=result.changed?"":result.message;
            // 成功时由新快照的事件计数原位替换动画，失败和跳过立即显示宿主反馈。
            if(navigation.current===generation && !result.changed)setCompacting(undefined);
          }catch(error){if(navigation.current===generation)setCompacting(undefined);throw error;}
        }
        break;
      case "show_context":setUsageOpen(true);if(/^\/[\w-]*(?:\s+all)?\s*$/i.test(draft)){setDraft("");setMentions([]);}setCommandResult("");setSlash(undefined);return;
      case "undo_preview":case "undo_confirm":case "list_permission_grants":case "revoke_permission_grant":
        message=await host.request({op:"cliReport",...target,content:text});break;
      case "open_model_picker":case "open_effort_picker":case "open_permissions":{
        const wanted=a.type==="open_model_picker"?"model":a.type==="open_effort_picker"?"effort":"permission";
        if(wanted==="model"?effort?.models?.length:wanted==="effort"?effort?.options.length && !effort.reason:effort?.permissionMode && !activeTurn)setPicker(wanted);
        else message="该设置当前不可用。";
        break;
      }
      case "set_permission_mode":await host.request({op:"setPermission",...target,mode:a.mode});break;
      case "set_effort":await host.request({op:"setEffort",...target,effort:a.effort});break;
      case "set_model":{
        const model=effort?.models?.find(function match(m){return m.modelId===a.modelId && (!a.provider || a.provider===m.provider) && !m.disabled;});
        if(!model){message="该模型不可用。";break;}
        await host.request({op:"setModel",...target,provider:model.provider,modelId:model.modelId});break;
      }
      case "list_skills":case "select_skill":{
        const rows=await host.request({op:"skills",...target});
        if(navigation.current!==generation)return;
        if(a.type==="list_skills"){setSkills(rows);setSkillsReady(true);if(composer.current?.value)return;setSkillIndex(0);setSlash({start:0,end:0,query:"",skillsOnly:true});setCommandResult("");restoreCaret(0);return;}
        else if(rows.some(function match(s){return s.qualifiedName===a.skill;}))setSelected([...new Set([...selected,a.skill])]);
        else message="没有匹配的 Skill。";
        break;
      }
      case "show_job":message=await host.request({op:"cliReport",...target,content:text});break;
      case "list_jobs":{
        const rows=await host.request({op:"jobs",...target});
        message=rows.map(function show(row){return row.jobId+" · "+row.status;}).join("\n")||"没有匹配的后台任务。";break;
      }
      case "stop_job":await host.request({op:"stopJob",...target,id:a.jobId});break;
      case "read_job_output":{const output=await host.request({op:"jobOutput",...target,id:a.jobId});message=[output.stdout.text,output.stderr.text].filter(Boolean).join("\n")||"暂无输出";break;}
      case "submit_prompt":{
        const signature=JSON.stringify([text,files.map(function file(f){return [f.name,f.size,f.lastModified];}),skillRefs,currentPins,fileMentions,quotes]);
        if(request.current?.session!==session || request.current.content!==signature){
          if(!activeTurn || a.delivery!=="queue"){message="排队需要正在执行的回合。";break;}
          request.current={id:crypto.randomUUID(),session,content:signature,delivery:"queue",turnId:activeTurn.id};
        }
        const frozen=request.current;
        cacheDraft();
        const offset=draft.lastIndexOf(a.content);
        const refs=fileMentions.filter(function inside(m){return offset>=0 && m.start>=offset;}).map(function shift(m){return {...m,start:m.start-offset};});
        const skillsInText=skillMentions.filter(function inside(m){return offset>=0 && m.start>=offset;}).map(function shift(m){return {...m,start:m.start-offset};});
        const notices=await host.request({op:"deliver",skillMentions:skillsInText,...(refs.length?{fileMentions:refs}:{}),...(chosen.length?{attachmentIds:chosen.map(i=>i.id)}:{}),...target,turnId:frozen.turnId!,requestId:frozen.id,content:quotePrompt(a.content,quotes),delivery:"queue",images:await Promise.all(files.map(fileImage)),skills:skillRefs,pinned:currentPins});
        clearSentDraft(frozen.id);
        message=notices?.join("\n")??"";
        break;
      }
      case "resume":
        if(activeTurn?.interaction?.kind==="retry")await host.request({op:"retry",...target,turnId:activeTurn.id,interactionId:activeTurn.interaction.id});
        else if(activeTurn?.interaction)message="请先处理当前审批或问题。";
        else if(view?.checkpointTurnId)message=await host.request({op:"resume",...target,turnId:view.checkpointTurnId});
        else message="当前会话没有可在此恢复的任务。";break;
      case "approve":
        if(activeTurn?.interaction?.kind!=="approval" || !activeTurn.interaction.decisions.includes(a.decision)){message="当前没有匹配的待审批请求。";break;}
        await host.request({op:"approve",...target,turnId:activeTurn.id,interactionId:activeTurn.interaction.id,decision:a.decision});break;
      case "cancel_turn":
        if(activeTurn)await host.request({op:"stop",...target,turnId:activeTurn.id,...(activeTurn.interaction?.kind==="question"?{question:true as const}:{})});else message="当前没有运行中的回合。";break;
      case "exit":{const saved=drafts.get(draftKey);if(saved)drafts.set(draftKey,{...saved,text:"",mentions:[],request:undefined});select(folder);return;}
      default:message="当前执行上下文不支持此命令。";
    }
    if(navigation.current===generation)setCommandResult(message);
  }
  /** 需要补参数时保留草稿，选择 Skill 仍插入原结构化引用。 */
  function chooseMatch(item:typeof matches[number]){
    if(!item.command){chooseSkill(item.name);return;}
    setSlash(undefined);
    if(slash && draft.slice(slash.end).trim()){void act(function run(){return executeCommand(item.name+draft.slice(slash.end),true);});return;}
    if(item.name==="/queue" || item.name==="/approve"){setDraft(item.name+" ");restoreCaret(item.name.length+1);return;}
    void act(function run(){return executeCommand(item.name,true);});
  }
  const catalogOpen=!!slash || showSkills || skillRefs.length>0;
  /** 两个入口共用同一次目录读取，切换会话后丢弃迟到结果。 */
  function loadCatalog(){
    if(!catalogOpen || skillsReady || !session)return;
    let current=true;
    setSkillError(false);
    void host.request({op:"skills",...target}).then(function loaded(rows){
      if(current){setSkills(rows);setSkillsReady(true);}
    },function failed(){if(current)setSkillError(true);});
    return function leave(){current=false;};
  }
  useEffect(loadCatalog,[catalogOpen,skillsReady,folder,session,host]);
  /** 只解析当前光标前独立输入的 slash 词；保留路径、选择区和词尾正文。 */
  function searchSkills(input:HTMLTextAreaElement){
    const end=input.selectionStart;
    const match=/(?:^|\s)\/([\p{L}\p{N}_-]*)$/u.exec(input.value.slice(0,end));
    if(!match || end!==input.selectionEnd || (end<input.value.length && !/\s/.test(input.value[end]))){setSlash(undefined);return;}
    setSlash({start:end-match[1].length-1,end,query:match[1]});setSkillIndex(0);
  }
  /** 只替换主动选择的查询词，Skill 通过结构化字段发送。 */
  function chooseSkill(name:string,range=slash??cursor.current){
    const label=skills.find(function match(s){return s.qualifiedName===name;})?.displayName;
    if(!label)return;
    let {start,end}=range;
    let text=draft, rows=mentions;
    const existing=skillMentions.find(function same(m){return m.skillRef===name;});
    if(existing){
      const left=existing.start,right=left+existing.label.length+1;
      function adjusted(offset:number){return offset<=left?offset:offset>=right?offset-(right-left):left;}
      start=adjusted(start);end=adjusted(end);
      text=text.slice(0,left)+text.slice(right);
      rows=replaceSkillRange(rows,left,right,0);
    }
    const token="/"+label;
    setDraft(text.slice(0,start)+token+text.slice(end));
    setMentions([...replaceSkillRange(rows,start,end,token.length),{skillRef:name,label,start}].sort(function byPosition(a,b){return a.start-b.start;}));
    setSelected(selected.filter(function implicit(v){return v!==name;}));
    setSlash(undefined);restoreCaret(start+token.length);
  }
  /** 文件菜单使用输入框最后一次选区，在草稿中插入完整路径。 */
  function watchFileSelection(){
    function add(event:Event){
      const {scope,path}=(event as CustomEvent).detail;
      if(!active || busy || scope!==panelKey || !validWorkPath(path) || !workFileKind(path))return;
      const input=composer.current;if(!input)return;
      const start=input.selectionStart,end=input.selectionEnd,token="@"+path;
      setDraft(draft.slice(0,start)+token+draft.slice(end));
      setMentions([...replaceSkillRange(mentions,start,end,token.length),{label:path,path,start}].sort(function order(a,b){return a.start-b.start;}));
      setSlash(undefined);restoreCaret(start+token.length);
    }
    window.addEventListener("work-add-file",add);return function leave(){window.removeEventListener("work-add-file",add);};
  }
  useLayoutEffect(watchFileSelection,[active,busy,panelKey,draft,mentions]);
  /** 恢复插入点，打开加号造成的焦点切换不改变替换区间。 */
  function restoreCaret(offset:number){
    const input=composer.current;
    cursor.current={start:offset,end:offset};
    requestAnimationFrame(function focus(){if(input?.isConnected){input.focus();input.setSelectionRange(offset,offset);}});
  }
  /** 按原生选择区对齐编辑，语音、粘贴及 IME 回写也按实际字符串差异更新。 */
  function editText(input:HTMLTextAreaElement){
    const next=input.value;
    if(next===draft)return;
    let start=0,end=draft.length,tail=next.length;
    const after=input.selectionStart;
    const anchor=Math.min(cursor.current.start,after);
    const oldEnd=draft.length-(next.length-after);
    if(oldEnd>=anchor && draft.slice(0,anchor)===next.slice(0,anchor) && draft.slice(oldEnd)===next.slice(after)){
      start=anchor;end=oldEnd;tail=after;
    }else {
    while(start<Math.min(end,tail,after) && draft[start]===next[start])start++;
    while(end>start && tail>start && draft[end-1]===next[tail-1]){end--;tail--;}
    }
    setMentions(replaceSkillRange(mentions,start,end,tail-start));
    setDraft(next);
    cursor.current={start:after,end:input.selectionEnd};
  }
  /** 从加号或退格移除该次展示位置；固定状态仍由图钉决定。 */
  function removeMention(m:DraftMention){
    const end=m.start+m.label.length+1;
    setDraft(draft.slice(0,m.start)+draft.slice(end));setMentions(replaceSkillRange(mentions,m.start,end,0));restoreCaret(m.start);
  }
  /** 组合输入、修饰键及普通斜杠文本沿用原生编辑行为。 */
  function composerKey(event:import("react").KeyboardEvent<HTMLTextAreaElement>){
    cursor.current={start:event.currentTarget.selectionStart,end:event.currentTarget.selectionEnd};
    if(composing || event.nativeEvent.isComposing || event.keyCode===229 || event.ctrlKey || event.altKey || event.metaKey)return;
    const input=event.currentTarget;
    const newline=event.shiftKey && event.key==="Enter";
    if(newline)setSlash(undefined);
    else if(event.shiftKey)return;
    if(input.selectionStart===input.selectionEnd && (event.key==="Backspace" || event.key==="Delete")){
      const m=mentions.find(function touches(m){const end=m.start+m.label.length+1;return event.key==="Backspace"?input.selectionStart>m.start && input.selectionStart<=end:input.selectionStart>=m.start && input.selectionStart<end;});
      if(m){event.preventDefault();removeMention(m);setSlash(undefined);return;}
    }
    if(slash && !newline){
      if(event.key==="Escape"){event.preventDefault();setSlash(undefined);return;}
      if(matches.length && (event.key==="ArrowDown" || event.key==="ArrowUp")){
        event.preventDefault();const index=(skillIndex+(event.key==="ArrowDown"?1:-1)+matches.length)%matches.length;setSkillIndex(index);
        const root=event.currentTarget.getRootNode();if(root instanceof ShadowRoot)root.getElementById("work-skill-"+index)?.scrollIntoView({block:"nearest"});
        return;
      }
      const item=matches[skillIndex];
      if(item && (event.key==="Enter" || event.key==="Tab")){
        event.preventDefault();
        if(event.key==="Tab" && item.command){setDraft(item.name+" ");setSlash(undefined);restoreCaret(item.name.length+1);}
        else chooseMatch(item);
        return;
      }
      if(["ArrowLeft","ArrowRight","Home","End","Tab"].includes(event.key))setSlash(undefined);
    }
    if(formatListKey(event,replaceListText))return;
    if(event.key==="Enter" && !newline){event.preventDefault();input.form?.requestSubmit();}
    /** 续号和缩进与原生编辑使用相同的引用坐标变换。 */
    function replaceListText(start:number,end:number,text:string){
      setDraft(draft.slice(0,start)+text+draft.slice(end));
      setMentions(replaceSkillRange(mentions,start,end,text.length));
      restoreCaret(start+text.length);
    }
  }
  const [,refreshExpansion]=useState(0);
  const lines=[...(view?.messages??[]),...(view?.turn?[view.turn.line]:[])];
  const jumpMarks=lines.flatMap(function marks(m){return m.role==="user"?[m]:(m.process??[]).flatMap(function prompt(s){return s.prompt?[s.prompt]:[];});});
  const anchoredIds=new Set(jumpMarks.map(function id(m){return m.id;}));
  for(const input of inputs)if((input.status==="pending" || input.status==="claimed" || input.editable) && !anchoredIds.has("input:"+input.inputId) && !anchoredIds.has(input.inputId))jumpMarks.push({id:input.inputId,role:"user",content:input.content});
  const [expandedTasks,setExpandedTasks]=useState<Record<string,boolean>>({});
  const activeFiles=activeTurn?.line?.diff;
  const totals=activeFiles?.length && activeFiles.every(function known(file){return !file.unknownStats;})
    ? activeFiles.reduce(function count(sum,file){return {added:sum.added+file.added,removed:sum.removed+file.removed};},{added:0,removed:0}):undefined;
  const todo=activeTurn?.feedback!=="正在停止"?activeTurn?.line?.todo:undefined;
  const usage=view?.usage;
  const usedPercent=lines.length>0 && usage && usage.currentContextTokens>0 && Number.isFinite(usage.currentContextTokens) && Number.isFinite(usage.contextWindowTokens) && usage.contextWindowTokens>0?Math.min(100,100*usage.currentContextTokens/usage.contextWindowTokens):undefined;
  /** 两种停止消息共用编辑器、一次重发请求和导航失效保护。 */
  function editControls(id:string,content:string){
    const {prompt,quotes}=replyQuoteDisplay(content);
    if(editing?.id!==id)return {button:<Button size="icon" variant="ghost" title="编辑消息" aria-label="编辑消息" onClick={function begin(event){const body=event.currentTarget.closest("article")?.querySelector(":scope > div > [data-prompt-body]");if(body){const {width,height}=body.getBoundingClientRect();setEditing({id,text:prompt,width,height});}}}><Pencil size={14}/></Button>};
    const draftEdit=editing;
    const disabled=busy || !draftEdit.text.trim() && !quotes.length;
    /** 编辑完成后带原引用重发，切换会话后忽略旧回执。 */
    function resend(){
      if(disabled)return;
      const generation=navigation.current,content=quotePrompt(draftEdit.text,quotes);
      void act(async function send(){await host.request({op:"resendInput",...target,id,content});if(navigation.current===generation)setEditing(undefined);});
    }
    /** 编辑框复用主输入框的列表规则，选词期间由输入法接管 Enter。 */
    function editKey(event:import("react").KeyboardEvent<HTMLTextAreaElement>){
      if(event.nativeEvent.isComposing || event.keyCode===229 || event.ctrlKey || event.altKey || event.metaKey)return;
      const input=event.currentTarget;
      if(formatListKey(event,function replace(start,end,text){
        input.setRangeText(text,start,end,"end");
        setEditing({...draftEdit,text:input.value});
      }))return;
      if(event.key==="Enter" && !event.shiftKey){event.preventDefault();resend();}
    }
    return {editor:<div className="relative grid w-max max-w-full" style={{minWidth:`min(${editing.width}px, 100%)`,minHeight:editing.height}}><span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-pre-wrap break-all">{editing.text+"\u200b"}</span><textarea aria-label="编辑消息" autoFocus rows={1} style={{minHeight:editing.height}} className="col-start-1 row-start-1 block min-w-0 field-sizing-content w-full resize-none border-0 bg-transparent p-0 outline-none [font:inherit]" value={editing.text} onKeyDown={editKey} onChange={function edit(e){setEditing({...editing,text:e.target.value});}}/></div>, button:<Button size="sm" disabled={disabled} onClick={resend}>发送</Button>};
  }
  const last=lines.filter(function turn(m){return !m.inherited && m.role==="assistant" && m.turnId;}).at(-1);
  const diffMessage=lines.find(function match(m){return m.turnId===(diffId||last?.turnId) && m.role==="assistant";});
  const patchTurn=diffMessage?.turnId;
  const patchKey=JSON.stringify([folder,session,patchTurn]);
  const diffRevision=diffMessage?.diff?.map(function summary(f){return [f.filePath,f.added,f.removed,f.diffText.length].join(":");}).join("|");
  /** 只有打开 Last Turn 时才向 Worker 读取该回合的完整补丁。 */
  function loadTurnPatch(){
    if(!active || changes && !changesVisible || scope!=="Last Turn" || !patchTurn)return;
    let current=true;
    void host.request({op:"turnDiff",...target,turnId:patchTurn}).then(function loaded(files){if(current)setTurnPatch({key:patchKey,files});},function failed(){if(current)setTurnPatch({key:patchKey,files:[],failed:true});});
    return function leave(){current=false;};
  }
  useEffect(loadTurnPatch,[host,patchKey,scope,active,changes,changesVisible,diffRevision,revision,branchAttempt]);
  const ready=turnPatch?.key===patchKey?turnPatch:undefined;
  const diffFiles=scope!=="Last Turn"?branch?.files:ready?.failed?diffMessage?.diff:ready?.files;
  const navigationView=<>{initFailed && !foldersFailed && <button onClick={function retry(){retryInit(function next(n){return n+1;});}}>上次会话列表读取失败 · 重试</button>}{foldersFailed && <small role="status">项目列表读取失败，正在重试。</small>}<WorkNavigation host={host} folders={folders} folder={folder} session={session} title={active ? view?.title : undefined} revision={revision} compact={compact} busy={busy} act={act} deleted={deleted} select={select} create={createChat} refreshFolders={async function refresh(){await refreshFolders();}} report={function report(e){setError(feedback(e));}}/></>;
  return <main className="flex h-full min-h-0 min-w-0 text-ink">{sidebar ? createPortal(<div className="flex h-full min-h-0 flex-col">{!active && error && <p role="alert" className="text-error">{error}</p>}<div className="min-h-0 flex-1">{navigationView}</div></div>,sidebar) : <aside className="w-64">{navigationView}</aside>}
    <section className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-4 py-2">{browserFailed && view && <button className="self-end text-xs" onClick={function retry(){retryBrowser(function next(n){return n+1;});}}>文件面板连接失败 · 重试</button>}{dragging && canDrop && <div role="status" className="pointer-events-none absolute inset-0 z-40 grid place-items-center rounded-xl border-2 border-dashed border-accent bg-surface/90 text-lg font-semibold text-ink"><div className="flex flex-col items-center gap-3"><ImagePlus size={48} strokeWidth={1.4} aria-hidden="true"/>松开以添加</div></div>}{!view && error && <p role="alert" className="text-error">{error}</p>}

    {!session ? <p role="status" className="m-auto text-center">{folder ? "选择已有对话或新建对话。" : "请选择工作区。"}</p> : !view ? <div role="status" className="m-auto space-y-2 text-center"><p>{readFailed?"会话读取失败":"正在读取会话…"}</p>{readFailed && <Button onClick={reloadView}>重新读取</Button>}</div> : <>
      <header className="relative -mx-4 shrink-0 border-b border-border px-4"><div className={panelOpen || !changes && !!scope?"":"pl-5"}><div className="overflow-y-auto px-9 [scrollbar-gutter:stable]"><div className="mx-auto flex w-full max-w-[860px] items-center justify-between gap-2 py-2"><h1 className="truncate font-semibold">{view.title}</h1>{readFailed && <Button variant="ghost" onClick={reloadView}>刷新失败 · 重新读取</Button>}{toolsFailed && <small role="status">后台任务与投递状态读取失败，正在重试。</small>}      {active && jobs.length>0 && <WorkJobsDialog key={panelKey} jobs={jobs} host={host} target={target}/>}</div></div></div></header>
      <div className="relative flex min-h-0 flex-1"><nav aria-label="对话定位" hidden={panelOpen || !changes && !!scope} className="max-h-full w-5 shrink-0 self-center">{jumpMarks.filter(function identified(m){return m.id;}).map(function mark(m){return <button key={m.id} className="group relative block h-3 w-full text-muted hover:text-ink" aria-label={m.content} onClick={function jump(){markScrollInput();Array.from(timeline.current?.querySelectorAll<HTMLElement>("[data-message]")??[]).find(function same(n){return n.dataset.message===m.id;})?.scrollIntoView({block:"center"});}}>―<span className="pointer-events-none absolute left-full top-0 z-10 hidden w-56 rounded bg-raised p-2 text-left text-xs shadow group-hover:block group-focus-visible:block">{m.content.slice(0,120)}</span></button>;})}</nav><div ref={timeline} className={"work-scroll min-w-0 min-h-0 overflow-y-auto overscroll-contain px-9 "+(view.messages.length || view.turn ? "flex-1" : "my-auto")} tabIndex={0} aria-label="对话内容" onScroll={trackTimelineScroll} onScrollCapture={function closeQuote(){if(quoteSelection)setQuoteSelection(undefined);}} onWheelCapture={markScrollInput} onTouchMoveCapture={markScrollInput}
        onPointerUp={readQuoteSelection} onKeyUp={function selectionKey(e){if(e.shiftKey && /^(?:Arrow|Home|End|Page)/.test(e.key))readQuoteSelection();}}
        onKeyDownCapture={function scrollKey(e){if(!e.defaultPrevented && /^(?:ArrowUp|ArrowDown|PageUp|PageDown|Home|End| )$/.test(e.key) && (e.key!==" " || e.target===e.currentTarget))markScrollInput();}}
        onPointerDownCapture={function scrollbar(e){if(e.clientX>=e.currentTarget.getBoundingClientRect().right-16)markScrollInput();}}
        onPointerMoveCapture={function scrollbar(e){if(e.buttons===1 && e.clientX>=e.currentTarget.getBoundingClientRect().right-16)markScrollInput();}}><div className="mx-auto w-full max-w-[860px] space-y-4 py-4">
      {lines.map(function message(item,i) {
        const key=session+":"+(item.role==="assistant" && item.turnId?item.turnId:item.id??i);
        const completed=item.role==="assistant" && item.terminal && item.status==="本轮已完成";
        const stopped=item.role==="assistant" && item.terminal && item.stopSource==="manual";
        const foldable=completed || stopped;
        const expanded=expandedTasks[key]??!!stopped;
        const seconds=item.durationMs===undefined?undefined:Math.floor(item.durationMs/1000);
        const process=foldable && !expanded?item.process?.filter(function prompt(step){return !!step.prompt;}):item.process;
        const visible={...item,process,steps:foldable && !expanded?undefined:item.steps};
        const editable=item.role==="user" && inputs.find(function own(i){return i.editable && i.delivery==="direct" && i.inputId===item.id;});
        const controls=editable?editControls(editable.inputId,item.content):undefined;
        return <div key={key}>{item.modelChange && <TimelineDivider text={item.modelChange}/>} {foldable && <button aria-expanded={expanded} className="inline-flex items-center gap-1 text-sm text-muted hover:text-ink" onClick={function toggle(){setExpandedTasks(function save(old){return {...old,[key]:!expanded};});}}>{seconds===undefined?(stopped?"已停止":"已完成"):(stopped?"Stoped for ":"Worked for ")+durationText(seconds)}{expanded?<ChevronUp size={16}/>:<ChevronDown size={16}/>}</button>}
          <Message onFork={forkReply} openLink={openLink} item={visible} editor={controls?.editor} editButton={controls?.button} host={host} target={target} showDiff={showDiff} running={!!view.turn?.running && !view.turn.interaction && view.turn.feedback!=="正在停止" && item===view.turn.line} act={act}/>
          {item.compactSequences?.map(function boundary(seq){return <TimelineDivider key={seq} text="上下文已压缩"/>;})}
          {compacting && item.role==="assistant" && compacting.turnId===item.turnId && compacting.count===(item.compactSequences?.length??0) && <TimelineDivider pending text="正在压缩上下文"/>}</div>;
      })}
      {view.turn && <>{view.turn.feedback && <p role="status">{view.turn.feedback}</p>}
      {view.turn.interaction && <InteractionForm key={view.turn.interaction.id} host={host} target={target} turnId={view.turn.id} item={view.turn.interaction} act={act} busy={busy} />}
      </>}
      {inputs.filter(function pending(i){return (i.editable || i.status==="pending" || i.status==="claimed") && !lines.some(function consumed(m){return m.id==="input:"+i.inputId || m.id===i.inputId || m.process?.some(function match(step){return step.prompt?.id==="input:"+i.inputId;});});}).map(function row(i){
        const item:WorkLine={role:"user",id:i.inputId,fileMentions:i.fileMentions,filePrompt:i.filePrompt,content:i.content,sourceThread:i.sourceThread,images:i.attachments,skillRefs:i.skills,skillMentions:i.skillMentions};
        const controls=i.editable?editControls(i.inputId,i.content):undefined;
        return <Message key={i.inputId} openLink={openLink} item={item} editor={controls?.editor} editButton={controls?.button} host={host} target={target} showDiff={showDiff} act={act} running={false}/>;})}

      </div></div>{!atEnd && <Button variant="outline" size="sm" className="absolute bottom-2 left-1/2 z-10 -translate-x-1/2 rounded-full px-4 shadow-sm" onClick={function latest(){follow.current=true;reading.current=undefined;alignTimeline();setAtEnd(true);}}><ArrowDown aria-hidden="true" className="text-accent"/>返回最新消息</Button>}</div>
      {active && !busy && quoteSelection && <Button ref={quoteMenu} type="button" size="sm" variant="outline" className={"fixed z-30 -translate-x-1/2 select-none shadow "+(quoteSelection.below?"":"-translate-y-full")} style={{left:quoteSelection.x,top:quoteSelection.y}} onPointerDown={function keepSelection(e){e.preventDefault();}} onClick={addQuote}>Add to chat</Button>}

      {view.blocked ? <p role="status">{effort?.model} {effort?.value} · {view.blocked}</p> : <form className={"relative mx-auto w-full max-w-[860px] shrink-0 space-y-2 pb-2 "+(!view.messages.length && !view.turn ? "mb-auto":"")} onSubmit={function submit(e) { e.preventDefault();
        if(!busy && !effortSaving && /^\/[\w-]+(?:\s|$)/.test(draft) && !mentions.some(function leading(m){return m.start===0;})){void act(function command(){return executeCommand(draft);});return;}
        if (hasInput && !busy && !effortSaving && view.turn?.interaction?.kind!=="question") void act(send); }}>

        {usageOpen && <div ref={usagePanel} role="dialog" aria-label="上下文用量" className="absolute bottom-full right-0 z-30 mb-2 max-h-[45vh] w-full max-w-sm overflow-auto rounded-lg border border-border bg-surface p-2 shadow"><div className="flex items-center justify-between px-2"><strong>上下文用量</strong><Button type="button" variant="ghost" size="sm" onClick={closeUsage}>关闭</Button></div><ContextUsageDetails inline usage={view.usage??undefined} canWrite={false} compacting={false} onOpenCompactConfirm={closeUsage}/></div>}
        {commandResult && <pre role="status" className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs">{commandResult}</pre>}
        {totals && <div className="mx-auto flex w-fit gap-2 rounded-full border border-border bg-surface px-3 py-1 text-xs tabular-nums" aria-label="当前回合文件变更"><span className="text-success">+{totals.added}</span><span className="text-error">−{totals.removed}</span></div>}
        {!!todo?.todos.length && <div key={activeTurn!.id} className="work-todo max-h-[30vh] overflow-y-auto"><TodoListCard desktop item={todo}/></div>}
        <div className="relative rounded-xl border border-input-border bg-surface p-2 focus-within:border-selected-border">
        {!!quotes.length && <ReplyQuotes quotes={quotes} disabled={busy} remove={function remove(id){setQuotes(function remaining(items){return items.filter(function keep(item){return item.id!==id;});});}}/>}
        {!!files.length && <div className="flex gap-2 overflow-x-auto py-2">{files.map(function thumbnail(f,i){return <DraftThumbnail key={f.name+":"+f.lastModified+":"+i} file={f} remove={function remove(){setFiles(files.filter(function keep(_,j){return j!==i;}));}}/>;})}</div>}
        {slash && <div id="work-skill-list" role="listbox" aria-label="选择命令或 Skill" className="absolute bottom-full left-0 z-20 mb-1 max-h-64 w-72 max-w-full overflow-y-auto rounded-lg border border-border bg-raised p-1 text-ink shadow-lg">{matches.map(function option(item,i){return <button type="button" tabIndex={-1} role="option" aria-selected={skillIndex===i} id={"work-skill-"+i} key={item.label} className={"block w-full truncate rounded px-3 py-2 text-left hover:bg-hover "+(i===skillIndex?"bg-selected":"")} onMouseDown={function keepFocus(e){e.preventDefault();}} onClick={function pick(){chooseMatch(item);}}>{item.label}</button>;})}{!matches.length && <p className="p-2 text-xs text-muted">{skillError?"无法读取 Skill 目录":skillsReady?"没有匹配的 Skill":"正在读取 Skill…"}</p>}</div>}
        <div className="relative"><div aria-hidden="true" hidden={composing} ref={mirror} className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words border-0 px-2 py-1.5 text-ink [font:inherit] [scrollbar-gutter:stable]"><SkillText text={draft} mentions={mentions} editing/>{draft.endsWith("\n")?"\u200b":null}</div><textarea ref={composer} rows={2} className="relative block max-h-48 min-h-14 w-full resize-none field-sizing-content overflow-y-auto whitespace-pre-wrap break-words border-0 bg-transparent px-2 py-1.5 text-transparent data-[composing=true]:text-ink caret-ink outline-none [font:inherit] [scrollbar-gutter:stable] placeholder:text-muted" data-composing={composing} onScroll={function sync(e){if(mirror.current){mirror.current.scrollTop=e.currentTarget.scrollTop;}}} onSelect={function remember(e){cursor.current={start:e.currentTarget.selectionStart,end:e.currentTarget.selectionEnd};}} aria-label="消息" aria-controls={slash?"work-skill-list":undefined} aria-autocomplete="list" aria-activedescendant={slash && matches[skillIndex]?"work-skill-"+skillIndex:undefined} onKeyDown={composerKey} onBlur={function close(){setSlash(undefined);}} onClick={function move(){setSlash(undefined);}} onCompositionStart={function compose(){setComposing(true);setSlash(undefined);}} onCompositionEnd={function end(e){setComposing(false);searchSkills(e.currentTarget);}} onPaste={function paste(e){const pasted=Array.from(e.clipboardData.files).filter(supportedImage);if(pasted.length){e.preventDefault();setFiles([...files,...pasted]);}}} placeholder="输入消息" value={draft} onChange={function edit(e) { editText(e.currentTarget);if(!(e.nativeEvent as InputEvent).isComposing)searchSkills(e.currentTarget); }} disabled={busy} /></div>
        <input ref={filePicker} className="hidden" type="file" multiple accept="image/png,image/jpeg,image/webp,image/gif" onChange={function attach(e){setFiles([...files,...Array.from(e.currentTarget.files??[])]);e.currentTarget.value="";}}/>
        <div className="flex items-end gap-2 pt-1"><div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {skillRefs.filter(function implicit(ref){return !skillMentions.some(function same(m){return m.skillRef===ref;});}).map(function implied(ref){return <button type="button" key={ref} className="rounded-md bg-selected px-1.5 text-xs text-accent" title="在光标处插入此 Skill" onClick={function insert(){chooseSkill(ref,cursor.current);}}>{currentPins.includes(ref)?"固定":"已选"} · {skills.find(function match(s){return s.qualifiedName===ref;})?.displayName??ref}</button>;})}
          <DropdownMenu onOpenChange={function reset(open){if(!open)setShowSkills(false);}}><DropdownMenuTrigger asChild><Button size="icon" variant="ghost" className="rounded-full" aria-label="添加图片或 Skill"><Plus/></Button></DropdownMenuTrigger>
            <DropdownMenuContent onCloseAutoFocus={function restore(e){e.preventDefault();composer.current?.focus();}} side="top" align="start" className="max-h-64 overflow-y-auto"><DropdownMenuItem onSelect={function attach(){filePicker.current?.click();}}><ImagePlus/>添加图片</DropdownMenuItem>
              <DropdownMenuItem disabled={busy} onSelect={function load(e){e.preventDefault();setSlash(undefined);setShowSkills(true);}}><Sparkles/>选择 Skill</DropdownMenuItem>
              {showSkills && !skills.length && <DropdownMenuItem disabled>{skillError?"无法读取 Skill 目录":skillsReady?"当前工作区没有可选 Skill":"正在读取 Skill…"}</DropdownMenuItem>}
              {showSkills && skills.map(function option(skill){const name=skill.qualifiedName, fixed=currentPins.includes(name), checked=skillRefs.includes(name);
                return <div key={name} className="flex items-center"><DropdownMenuItem className="min-w-0 flex-1" title={skill.description} onSelect={function toggle(){const m=skillMentions.find(function match(m){return m.skillRef===name;});if(m)removeMention(m);else chooseSkill(name,cursor.current);}}><Check className={checked?"":"invisible"}/><span className="truncate">{skill.displayName}</span></DropdownMenuItem>
                  <DropdownMenuItem aria-label={(fixed?"取消固定 ":"固定 ")+skill.displayName} title={fixed?"取消固定":"固定"} className={fixed?"text-accent":""} onSelect={function pin(e){e.preventDefault();setPinned(fixed?currentPins.filter(function keep(v){return v!==name;}):[...currentPins,name]);if(!fixed && !skillMentions.some(function same(m){return m.skillRef===name;}))chooseSkill(name,cursor.current);}}><Pin/></DropdownMenuItem></div>;
              })}</DropdownMenuContent></DropdownMenu>
          <WorkspacePath id={folder} className="block min-w-0 flex-1 truncate text-xs text-muted"/>
        </div><div className="ml-auto flex min-w-0 items-center justify-end gap-0.5 sm:gap-1">
          {usedPercent!==undefined && <button type="button" ref={usageTrigger} aria-expanded={usageOpen} onClick={function toggleUsage(){if(usageOpen)closeUsage();else setUsageOpen(true);}} aria-describedby="work-usage-detail" className="group relative shrink-0 text-xs text-muted"><svg aria-label={"上下文已用 "+Math.round(usedPercent)+"%"} width="20" height="20" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2" opacity=".25"/><circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2" pathLength="100" strokeDasharray={usedPercent+" "+(100-usedPercent)} transform="rotate(-90 10 10)"/></svg><span role="tooltip" id="work-usage-detail" className="absolute bottom-full right-0 z-20 hidden w-max rounded border border-border bg-raised p-2 shadow group-hover:block group-focus:block">{usage && usedPercent!==undefined?"已用 "+usage.currentContextTokens.toLocaleString("en-US")+" / 共 "+usage.contextWindowTokens.toLocaleString("en-US",{notation:"compact",maximumFractionDigits:2})+" token":"用量未知"}</span></button>}
          {effort?.permissionMode && <Select open={picker==="permission"} onOpenChange={function toggle(open){setPicker(open?"permission":undefined);}} value={effort.permissionMode} disabled={busy || effortSaving || !!activeTurn} onValueChange={function permission(mode){
            if(mode!=="ask" && mode!=="auto_approve" && mode!=="full_access")return;
            const generation=navigation.current;
            void act(async function save(){const next=await host.request({op:"setPermission",...target,mode});if(navigation.current===generation)setEffort(next);});
          }}><SelectTrigger aria-label="会话权限" className="h-8 w-auto min-w-0 gap-1 work-composer-select border-transparent bg-transparent px-1 shrink-0"><SelectValue/></SelectTrigger><SelectContent side="top"><SelectItem value="ask">每次询问</SelectItem><SelectItem value="auto_approve">为我审批</SelectItem><SelectItem value="full_access">完全访问</SelectItem></SelectContent></Select>}
          {effortFailed && <Button variant="ghost" onClick={function retry(){retryEffort(function next(n){return n+1;});}}>重读模型设置</Button>}<Select open={picker==="model"} onOpenChange={function toggle(open){setPicker(open?"model":undefined);}} value={JSON.stringify([effort?.provider,effort?.model])} disabled={busy || effortSaving || !effort?.models?.length} onValueChange={function model(value){void saveSetting(value,true);}}>
            <SelectTrigger aria-label="会话模型" title={activeTurn?"模型从下轮生效":"会话模型"} className="h-8 w-auto min-w-0 gap-1 work-composer-select border-transparent bg-transparent px-1 max-w-48 shrink"><span className="truncate">{effort?.model ?? (effortFailed?"模型未读取":"读取模型中…")}</span></SelectTrigger>
            <SelectContent side="top" align="end">{effort?.models?.map(function option(m){const key=JSON.stringify([m.provider,m.modelId]);return <SelectItem key={key} value={key} disabled={m.disabled}>{m.provider} / {m.modelId}</SelectItem>;})}</SelectContent></Select>
          <Select open={picker==="effort"} onOpenChange={function toggle(open){setPicker(open?"effort":undefined);}} value={effort?.value ?? ""} disabled={busy || effortSaving || !effort?.options.length || !!effort.reason} onValueChange={function strength(value){void saveSetting(value);}}><SelectTrigger aria-label="会话思考强度" title={effort?.reason ?? (activeTurn?"强度从下轮生效":"会话思考强度")} className="h-8 w-auto min-w-0 gap-1 work-composer-select border-transparent bg-transparent px-1 shrink-0"><SelectValue placeholder="默认强度"/></SelectTrigger>
            <SelectContent side="top" align="end">{effort?.options.map(function option(v){return <SelectItem key={v} value={v}>{v}</SelectItem>;})}</SelectContent></Select>
          {stopPrimary && activeTurn ? <Button key="stop" size="icon" className="rounded-full motion-safe:animate-pulse" aria-label="停止当前回合" title="停止当前回合" disabled={busy} onClick={function stop(){const turnId=activeTurn.id;void act(function cancel(){return host.request({op:"stop",...target,turnId});});}}><Square className="fill-current"/></Button> :
            <Button key="send" size="icon" type="submit" className="rounded-full" aria-label={activeTurn?"投递":"发送"} title={activeTurn?"投递":"发送"} disabled={busy || effortSaving || !hasInput || view.turn?.interaction?.kind==="question"}><ArrowUp/></Button>}</div></div></div></form>}
      {error && <p role="alert" className="self-center text-sm text-error">{error}</p>}
    </>}</section>{scope && active && (!changes || changesVisible) && (changes ? createPortal(renderDiff(),changes) : renderDiff())}</main>;
  /** 展示当前工作区或指定轮次的差异。 */
  function renderDiff(){
    function fileId(path:string){return JSON.stringify([panelKey,scope,scope==="Last Turn"?patchTurn:branch?.label,path]);}
    const allOpen=!!diffFiles?.length && diffFiles.every(function opened(f){return openedFiles.has(fileId(f.filePath));});
    const historical=!!diffId && diffId!==last?.turnId;
    /** 复用原生 details 的 toggle 事件，批量操作和单文件操作共用展开状态。 */
    function expandAll(e:import("react").MouseEvent<HTMLButtonElement>,open:boolean){
      e.currentTarget.closest("aside")?.querySelectorAll("details").forEach(function toggle(row){row.open=open;});
    }
    return <aside aria-label="Diff" className="flex h-full min-w-0 flex-col gap-2 p-3">{scope==="Last Turn" && <p>{historical?"所选回合":"最近回合"} · {patchTurn?.slice(0,8)}</p>}<div className="flex shrink-0 items-center justify-between"><Select value={scope==="Last Turn" && diffId?"message":scope} onValueChange={function change(value){setBranch(undefined);setDiffId("");setScope(gitScopes.find(function match(s){return s===value;}) ?? "Last Turn");}}><SelectTrigger aria-label="Git 差异范围" className="inline-flex w-40"><SelectValue>{scope==="Last Turn" && historical?"所选回合":scope}</SelectValue></SelectTrigger><SelectContent><SelectItem value="Last Turn">Last Turn</SelectItem>{gitScopes.map(function option(s){return <SelectItem key={s} value={s}>{s}</SelectItem>;})}</SelectContent></Select>{!!diffFiles?.length && <Button variant="ghost" size="icon" title={allOpen?"全部收起":"全部展开"} aria-label={allOpen?"全部收起":"全部展开"} onClick={function toggle(e){expandAll(e,!allOpen);}}>{allOpen?<ChevronsDownUp/>:<ChevronsUpDown/>}</Button>}</div>{!changes && <Button variant="ghost" onClick={function back(){setScope(undefined);}}>返回会话</Button>}
      {scope!=="Last Turn" && <p>{branch?.label??(branchFailed?"读取失败":"正在读取…")}{branchFailed && <button onClick={function retry(){retryBranch(function next(n){return n+1;});}}>重试</button>}{branch && !branch.files.length && " · 没有文件变更"}</p>}{scope==="Last Turn" && (ready?.failed?<p role="status">完整补丁读取失败，显示已保存摘要。<Button variant="ghost" onClick={function retry(){retryBranch(function next(n){return n+1;});}}>重试</Button></p>:patchTurn && !ready?<p>正在读取该轮变更…</p>:!diffFiles?.length && <p>本轮没有文件变更</p>)}
      <div className="min-h-0 flex-1 overflow-y-auto">
      {diffFiles?.map(function file(f){const key=fileId(f.filePath);return <WorkDiffFileRow key={key} initiallyOpen={openedFiles.has(key)} onExpanded={function remember(open){if(open)openedFiles.add(key);else openedFiles.delete(key);refreshExpansion(function next(n){return n+1;});}} file={f} cancel={cancelBranch} load={function full(fileKey,requestId){return host.request({op:"branch",workspaceId:folder,requestId,fileKey,comparison:{scope:scope && scope!=="Last Turn"?scope:"Uncommitted"}});}}/>;})}</div></aside>;}
}

/** 宿主通过可见标记挂载或卸载观察；任务仍归独立 Worker 管理。 */
export function mount(element: HTMLElement, host: WorkSessionBridge,sidebar?:HTMLElement,changes?:HTMLElement) {
  const root = createRoot(element);
  const drafts=new Map<string,WorkDraft>();const diffMemory:DiffMemory=new Map();const openedFiles=new Set<string>();
  function render() { const data=element.dataset;root.render(data.active==="true" || sidebar && data.navigation==="true" ? <WorkPage host={host} drafts={drafts} diffMemory={diffMemory} openedFiles={openedFiles} sidebar={sidebar} changes={changes} compact={data.compact==="true"} active={data.active==="true"} defaultDelivery={data.delivery==="queue"?"queue":"steer"} changesVisible={data.changesVisible==="true"} panelOpen={data.panelOpen==="true"} /> : null); }
  const observer = new MutationObserver(render);
  observer.observe(element,{ attributes: true, attributeFilter: ["data-active","data-navigation","data-panel-open","data-changes-visible","data-compact","data-delivery"] });
  render();
  return function dispose() { observer.disconnect(); root.unmount(); };
}


