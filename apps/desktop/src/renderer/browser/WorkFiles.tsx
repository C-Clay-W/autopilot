// 每个窗口按 Work 会话保留阅读位置与目录展开状态。
import {useEffect,useLayoutEffect,useMemo,useReducer,useRef,useState} from "react";
import {Braces,Code2,ChevronDown,ChevronRight,File,FileCode2,FileText,FolderClosed,FolderOpen,FolderTree,Folders,RefreshCw,X} from "lucide-react";
import {Button} from "../components/ui/button";
import {DropdownMenu,DropdownMenuContent,DropdownMenuItem,DropdownMenuTrigger} from "../components/ui/dropdown-menu";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {Element,Root} from "hast";
import {visit} from "unist-util-visit";
import GithubSlugger from "github-slugger";
import {workFileKind} from "../../shared/work/work-file-path";
import type {DirectoryPage,FileTextResult} from "../../shared/work/work-file-types";
import {highlightWorkFile} from "./work-file-highlight";

export interface WorkFileLocation {path:string;line?:number;section?:string;resolve?:boolean}
type Folder=DirectoryPage & {expanded:boolean;busy?:boolean;error?:string};
type Tab={path:string;resolve?:boolean;text?:string;raw?:boolean;error?:string;loading?:boolean;scroll:number;left?:number;location?:Pick<WorkFileLocation,"line"|"section">;revision:number};
type Memory={folders:Map<string,Folder>;tabs:Tab[];active:string;tree:boolean;top:number;update?:()=>void};
const sessions=new Map<string,Memory>();
/** 树与标签共用文件类型标记，源代码与配置文件易于区分。 */
function FileMark({path}:{path:string}){
  const kind=workFileKind(path);
  const Icon=kind==="markdown"?FileText:/\.jsonc?$/i.test(path)?Braces:kind==="code"?FileCode2:File;
  return <Icon aria-hidden="true" className="size-4 shrink-0 text-muted"/>;
}
/** 将已授权的文件正文放入无脚本、无同源权限的独立文档，换页时回收对象地址。 */
function HtmlPreview({text}:{text:string}){
  const frame=useRef<HTMLIFrameElement>(null);
  function display(){
    const policy="<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'\">";
    const url=URL.createObjectURL(new Blob(["<!doctype html>",policy,text],{type:"text/html;charset=utf-8"}));
    if(frame.current)frame.current.src=url;
    return function release(){URL.revokeObjectURL(url);};
  }
  useLayoutEffect(display,[text]);
  return <iframe title="HTML 页面预览" ref={frame} sandbox="" referrerPolicy="no-referrer" className="h-full w-full border-0 bg-white"/>;
}
/** HTML 链接默认预览，带源码行号时沿用代码定位。 */
function isHtml(path:string){return /\.html?$/i.test(path);}
/** Markdown 块保留源码行号，标题同时接受 GitHub 锚点和唯一的章节号。 */
function sourceLines(){
  /** 取标题中的文本，包括代码和强调，忽略标签本身。 */
  function headingText(element:Element):string{
    return element.children.map(function text(child){return child.type==="text"?child.value:child.type==="element"?headingText(child):"";}).join("");
  }
  return function annotate(root:Root){
    const slugs=new GithubSlugger();
    visit(root,"element",function mark(node){
      if(node.position)node.properties["data-line"]=node.position.start.line;
      if(!/^h[1-6]$/.test(node.tagName))return;
      const title=headingText(node);
      node.properties["data-slug"]=slugs.slug(title);
      const section=/^\s*§?\s*(\d+(?:\.\d+)*)(?:[.、:：](?!\d)|\s|$)/u.exec(title)?.[1];
      if(section)node.properties["data-section"]=section;
    });
  };
}
/** 文件错误只展示已归类的原因，避免带出宿主路径。 */
function fileError(error:unknown){
  const code=String(error).match(/\b(?:WORK_[A-Z_]+|ENOENT|ENOTDIR)\b/g)?.at(-1)??"";
  return ({
    WORK_FILE_MISSING:"工作区中找不到此文件，可能已经移动或删除。",
    WORK_FILE_AMBIGUOUS:"找到多个同名文件，请使用工作区相对路径。",
    WORK_FILE_SCOPE:"当前会话的文件预览已失效，请重新打开会话。",
    WORK_OWNERSHIP_DENIED:"当前会话的文件预览已失效，请重新打开会话。",
    WORK_FILE_SIZE:"文件超过 2 MiB 预览上限。",
    WORK_FILE_TYPE:"该文件格式无法预览。",
    WORK_FILE_ENCODING:"文件不是有效的 UTF-8 文本，无法预览。",
    WORK_FILE_CHANGED:"读取期间文件已发生变化，请刷新重试。",
    WORK_FILE_PATH:"无法访问此工作区内的文件路径。",
    WORK_TRUST_REQUIRED:"请重新信任该工作区后预览文件。",
  } as Record<string,string>)[code]??"无法读取此文件，请检查读取权限后刷新。";
}
/** 同一作用域只更新自己的缓存；卸载后的请求不会切换当前面板。 */
export interface FileReaderPort {
  list(path:string,offset:number):Promise<DirectoryPage>;
  read(path:string):Promise<FileTextResult>;
  resolve(path:string):Promise<string>;
  copy(path:string):Promise<void>;
  add(path:string):void;
}
/** 阅读器只使用当前会话宿主传入的文件能力。 */
export function WorkFiles({scope,location,consumed,port,initialTree=false}:{scope:string;location?:WorkFileLocation;consumed():void;port:FileReaderPort;initialTree?:boolean}){
  const [m]=useState(function restore(){
    const prior=sessions.get(scope);if(prior)return prior;
    const memory:Memory={folders:new Map(),tabs:[],active:"",tree:initialTree,top:0};sessions.set(scope,memory);return memory;
  });
  const [,draw]=useReducer(function next(n:number){return n+1;},0);
  const [menu,setMenu]=useState<string>(),[notice,setNotice]=useState("");
  const [tabMenu,setTabMenu]=useState<string>();
  const body=useRef<HTMLDivElement>(null),tree=useRef<HTMLElement>(null);
  const tab=m.tabs.find(function selected(t){return t.path===m.active;});
  const raw=!!tab?.raw && !tab.location?.section;
  /** 每次只追加所选目录的一页，失败保留原页以便重试。 */
  async function list(path:string){
    let row=m.folders.get(path);
    if(!row){row={entries:[],expanded:true};m.folders.set(path,row);}
    if(row.busy)return;
    row.busy=true;row.error=undefined;draw();
    try{const page=await port.list(path,row.entries.length);row.entries.push(...page.entries);row.next=page.next;}
    catch{row.error="目录不可读取，重试";}
    finally{row.busy=false;m.update?.();}
  }
  /** 同一路径复用标签；刷新只接受该标签最后一次读取。 */
  async function open(path:string,position?:Tab["location"],refresh=false,resolve?:boolean){
    let t=m.tabs.find(function same(v){return v.path===path;});
    if(!t){t={path,scroll:0,revision:0};m.tabs.push(t);}
    if(position?.line && isHtml(path))t.raw=true;
    m.active=path;t.location=position;t.resolve=resolve??t.resolve;draw();
    if(!refresh && (t.text!==undefined || t.loading))return;
    const revision=++t.revision;t.error=undefined;
    t.loading=true;
    try{
      const resolved=t.resolve?await port.resolve(path):path;
      const data=await port.read(resolved);
      if(t.revision===revision && m.tabs.includes(t)){
        const prior=m.tabs.find(function same(other){return other!==t && other.path===data.path;});
        if(m.active===t.path)m.active=data.path;
        if(prior){prior.text=data.text;prior.error=undefined;prior.location=t.location;if(t.location?.line && isHtml(data.path))prior.raw=true;prior.revision++;prior.loading=false;m.tabs=m.tabs.filter(function keep(item){return item!==t;});}
        else{t.path=data.path;t.text=data.text;t.resolve=false;}
      }
    }catch(e){if(t.revision===revision && m.tabs.includes(t)){t.text=undefined;t.error=fileError(e);}}
    finally{if(t.revision===revision)t.loading=false;}
    m.update?.();
  }
  /** 批量关闭后尽量保留活动文件，仅在它被关闭时切换。 */
  function closeTabs(keep:(tab:Tab,index:number)=>boolean){
    m.tabs=m.tabs.filter(keep);
    if(!m.tabs.some(function active(t){return t.path===m.active;}))m.active=m.tabs.at(-1)?.path??"";
    setTabMenu(undefined);draw();
  }
  /** 挂载恢复树位置；未完成的首次请求在当前组件重新取得结果后绘制。 */
  function initial(){m.update=draw;return function leave(){m.update=undefined;};}
  useLayoutEffect(initial,[m]);
  /** 展开目录时才读取根目录并恢复原目录滚动位置。 */
  function restoreTree(){if(m.tree){if(!m.folders.has(""))void list("");if(tree.current)tree.current.scrollTop=m.top;}}
  useLayoutEffect(restoreTree,[m,m.tree]);
  /** 消息传来的行号可重新定位已打开的标签。 */
  function navigate(){if(location){m.tree=false;void open(location.path,location.line || location.section?location:undefined,false,location.resolve);consumed();}}
  useEffect(navigate,[location]);
  /** 代码使用固定行高；Markdown 选择含目标行的最近渲染块。 */
  function position(){
    const el=body.current;if(!tab || !el || tab.text===undefined)return;
    el.scrollLeft=tab.left??0;
    if(tab.location){
      const {line,section}=tab.location;
      if(section)tab.raw=false;
      if((tab.raw || workFileKind(tab.path)==="code") && line)el.scrollTop=(el.querySelector("pre")?.offsetTop??0)+(line-1)*20;
      else if(line){
        const nodes=Array.from(el.querySelectorAll<HTMLElement>("[data-line]"));
        (nodes.filter(function before(n){return Number(n.dataset.line)<=line;}).at(-1)??nodes[0])?.scrollIntoView({block:"start",inline:"nearest"});
      }else if(section){
        const headings=Array.from(el.querySelectorAll<HTMLElement>("[data-slug]"));
        const number=/^§(\d+(?:\.\d+)*)$/.exec(section)?.[1];
        const numbered=number?headings.filter(function match(h){return h.dataset.section===number;}):[];
        const heading=numbered.length===1?numbered[0]:headings.find(function match(h){return h.dataset.slug===section;});
        heading?.scrollIntoView({block:"start",inline:"nearest"});
      }
      tab.scroll=el.scrollTop;tab.location=undefined;
    }else el.scrollTop=tab.scroll;
  }
  useLayoutEffect(position,[tab,tab?.text,tab?.location,raw]);
  const previewPath=tab?.path,previewText=tab?.text;
  /** 跑语法分析时复用原文快照，滚动或相同文件的定位无需重算。 */
  function highlight(){if(!previewPath || previewText===undefined || workFileKind(previewPath)!=="code")return;
    const html=highlightWorkFile(previewPath,previewText);
    if(html!==undefined)return <pre className="work-file-code select-text font-mono leading-[20px]" dangerouslySetInnerHTML={{__html:html}}/>;}
  const highlighted=useMemo(highlight,[previewPath,previewText]);
  /** 展开时才读取子层。条目菜单同时接受鼠标与键盘。 */
  function rows(path:string):import("react").ReactNode{
    const dir=m.folders.get(path);if(!dir?.expanded)return;
    return <ul className={path?"ml-2.5 border-l border-border pl-2":"px-1"}>{dir.entries.map(function entry(e){
      const expanded=!!m.folders.get(e.path)?.expanded;
      const Chevron=expanded?ChevronDown:ChevronRight,Folder=expanded?FolderOpen:FolderClosed;
      return <li key={e.path}>
      <button className="flex h-7 w-full min-w-0 items-center gap-1.5 rounded px-1 text-left text-[13px] hover:bg-hover focus-visible:outline-offset-[-2px] aria-[current=page]:bg-selected aria-[current=page]:text-accent-soft" title={e.path} aria-current={!e.directory && tab?.path===e.path?"page":undefined} aria-expanded={e.directory?expanded:undefined}
        onContextMenu={function show(ev){ev.preventDefault();setMenu(e.path);}} onKeyDown={function key(ev){if(ev.key==="ContextMenu" || ev.shiftKey && ev.key==="F10"){ev.preventDefault();setMenu(e.path);}if(ev.key==="Escape")setMenu(undefined);}}
        onClick={function select(){setMenu(undefined);if(!e.directory){if(workFileKind(e.path))void open(e.path,undefined,true);return;}const child=m.folders.get(e.path);if(child){child.expanded=!child.expanded;draw();}else void list(e.path);}}>
        {e.directory?<><Chevron aria-hidden="true" className="size-3 shrink-0 text-muted"/><Folder aria-hidden="true" className="size-4 shrink-0 text-muted"/></>:<><span className="w-3 shrink-0"/><FileMark path={e.path}/></>}
        <span className="truncate">{e.name}</span></button>
      {menu===e.path && <div className="my-1 grid gap-1 rounded-md border border-border bg-raised p-1 text-xs [&_button]:rounded [&_button]:px-2 [&_button]:py-1.5 [&_button]:text-left [&_button:hover]:bg-hover">
        <button onClick={async function copy(){setMenu(undefined);try{await port.copy(e.path);setNotice("已复制相对路径");}catch{setNotice("复制失败");}}}>复制相对路径</button>
        {!e.directory && workFileKind(e.path) && <button onClick={function add(){port.add(e.path);setMenu(undefined);}}>添加到聊天</button>}
      </div>}{e.directory && rows(e.path)}</li>;})}
      {(dir.error || dir.next!==undefined) && <li><button disabled={dir.busy} onClick={function more(){void list(path);}}>{dir.error??"更多"}</button></li>}
      {dir.busy && <li>读取中…</li>}</ul>;
  }
  return <section className="flex min-h-0 flex-1 flex-col text-sm">
    <header className="flex min-h-11 shrink-0 items-center gap-2 border-y border-border px-2 py-1">
      <nav aria-label="文件标签" className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
        {m.tabs.map(function label(t){
          return <DropdownMenu key={t.path} modal={false} open={tabMenu===t.path} onOpenChange={function change(open){setTabMenu(open?t.path:undefined);}}>
            <div className={"flex min-w-0 shrink-0 items-center rounded-md "+(tab===t?"bg-selected text-accent-soft":"")}
              onContextMenu={function context(e){e.preventDefault();setTabMenu(t.path);}}
              onKeyDown={function keyboard(e){if(e.key==="ContextMenu" || e.shiftKey && e.key==="F10"){e.preventDefault();setTabMenu(t.path);}}}>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="sm" aria-current={tab===t?"page":undefined} title={t.path} className="max-w-44 justify-start gap-2 px-2.5 aria-current:bg-transparent" onPointerDown={function select(e){if(e.button===0){e.preventDefault();e.currentTarget.focus();}}} onKeyDown={function select(e){if(e.key==="Enter" || e.key===" "){e.preventDefault();void open(t.path);}}} onClick={function select(){void open(t.path);}}>
                <FileMark path={t.path}/><span className="truncate">{t.path.split("/").at(-1)}</span>
              </Button></DropdownMenuTrigger>
              <Button variant="ghost" size="icon" className="size-6" title="关闭文件标签" aria-label={"关闭 "+t.path} onClick={function close(){closeTabs(function keep(item){return item!==t;});}}><X size={12}/></Button>
            </div>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={function others(){closeTabs(function keep(item){return item===t;});}}>关闭其他</DropdownMenuItem>
              <DropdownMenuItem onSelect={function all(){closeTabs(function keep(){return false;});}}>关闭所有</DropdownMenuItem>
              <DropdownMenuItem onSelect={function right(){const end=m.tabs.indexOf(t);closeTabs(function keep(_item,index){return index<=end;});}}>关闭右侧</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>;
        })}
      </nav>
      <Button variant="ghost" size="icon" aria-expanded={m.tree} aria-pressed={m.tree} aria-label={m.tree?"收起目录":"展开目录"} title={m.tree?"收起目录":"展开目录"} onClick={function toggle(){m.tree=!m.tree;draw();}}><Folders/></Button>
    </header>
    <div className="flex min-h-0 flex-1"><article className="flex min-w-0 flex-1 flex-col">{tab && <header className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-2">
      <span title={tab.path} className="mr-auto flex min-w-0 items-center gap-2 rounded-md bg-raised px-2.5 py-1 text-xs"><FileMark path={tab.path}/><span className="truncate">{tab.path}</span></span>
      {(workFileKind(tab.path)==="markdown" || isHtml(tab.path)) && <Button variant="ghost" size="icon" aria-label={isHtml(tab.path)?"HTML 源码":"Markdown 原文"} aria-pressed={raw} title={raw?"查看预览":"查看原文"} onClick={function toggleSource(){tab.raw=!raw;draw();}}><Code2/></Button>}
      <Button variant="ghost" size="icon" title="刷新" aria-label="刷新" onClick={function refresh(){void open(tab.path,undefined,true);}}><RefreshCw/></Button>
      <Button variant="ghost" size="icon" title="关闭" aria-label="关闭" onClick={function close(){closeTabs(function keep(t){return t!==tab;});}}><X/></Button>
    </header>}
      <div ref={body} className="relative min-h-0 flex-1 overflow-auto px-4 py-3" onScroll={function remember(e){if(tab){tab.scroll=e.currentTarget.scrollTop;tab.left=e.currentTarget.scrollLeft;}}}>
      {!tab?"从目录选择文件":tab.error?<p role="status">{tab.error} <Button variant="ghost" onClick={function retry(){void open(tab.path,tab.location,true);}}>重新读取</Button></p>:(tab.text===undefined?"读取中…":isHtml(tab.path) && !raw?<HtmlPreview text={tab.text}/>:workFileKind(tab.path)==="markdown" && !raw?<div className="space-y-3 break-words leading-relaxed [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-medium [&_table]:w-full [&_th]:text-left [&_td]:align-top [&_td]:border [&_th]:border [&_th]:border-border [&_td]:border-border [&_th]:p-2 [&_td]:p-2 [&_h1]:text-2xl [&_h2]:text-xl [&_h3]:text-lg [&_ul]:list-disc [&_ol]:list-decimal [&_li]:ml-5 [&_pre]:overflow-x-auto [&_blockquote]:border-l-2 [&_blockquote]:pl-2"><Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[sourceLines]} disallowedElements={["img","a"]} unwrapDisallowed>{tab.text}</Markdown></div>:highlighted??<pre className="select-text font-mono leading-[20px]">{tab.text}</pre>)}</div></article>
    <aside ref={tree} hidden={!m.tree} aria-label="工作区目录" className="w-2/5 max-w-72 shrink-0 overflow-auto border-l border-border bg-raised/40" onScroll={function remember(e){m.top=e.currentTarget.scrollTop;}}><div className="sticky top-0 z-1 mb-1 flex h-11 items-center gap-2 border-b border-border bg-surface px-3 text-xs font-semibold text-muted"><FolderTree aria-hidden="true" className="size-4"/>工作区目录</div>{rows("")}</aside></div><span role="status" className="text-xs text-muted">{notice}</span></section>;
}
