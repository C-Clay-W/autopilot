/** 原样展示用户提示、Skill 坐标与可独立查看的摘录。 */
import {useContext} from "react";
import {requestedWorkFile} from "../../../../desktop/plugins/work-session/work-file-links";
import {WorkFileActions,type FileMention} from "./work-file-actions";
import {replyQuoteDisplay,type ReplyQuote} from "@/lib/work-prompt";
import type {SelectedSkill} from "../chat-page-types";

/** 每个标签各自定位预览，键盘焦点与鼠标悬停等价。 */
export function QuoteChips({quotes,remove}:{quotes:ReplyQuote[];remove?:(id:string)=>void}){
  return <div aria-label="回复引用" className="flex flex-wrap gap-1">{quotes.map(function chip(q,i){return <span key={q.id} className="relative inline-flex border border-ink px-1 text-xs"><span tabIndex={0} className="peer">❝ 引用 {i+1}</span><span role="tooltip" className="absolute bottom-full left-0 z-30 hidden max-h-64 w-60 overflow-auto whitespace-pre-wrap border border-ink bg-card p-2 peer-hover:block peer-focus:block">{q.text}</span>{remove && <button type="button" aria-label={'移除引用 '+(i+1)} onClick={function del(){remove(q.id);}}>×</button>}</span>;})}</div>;
}
/** 按真实位置绘制标签，其余文本仅识别 HTTP(S) 网址。 */
export function PromptText({text,skills=[],files=[],interactive=false}:{text:string;skills?:SelectedSkill[];files?:FileMention[];interactive?:boolean}){
  const actions=useContext(WorkFileActions);
  const parts:React.ReactNode[]=[];
  let offset=0;
  /** 只绘制当前两标签之间的普通文字。 */
  function plain(end:number){
    const piece=text.slice(offset,end);
    for(const match of piece.matchAll(/https?:\/\/\S+/gi)){
      if(!URL.canParse(match[0]))continue;
      const at=end-piece.length+match.index;
      parts.push(text.slice(offset,at),<span key={"url"+at} className="text-accent underline">{match[0]}</span>);
      offset=at+match[0].length;
    }
    parts.push(text.slice(offset,end));offset=end;
  }
  const requested=interactive && requestedWorkFile(text,files);
  const requestedAt=requested?text.lastIndexOf(requested):-1;
  const requestedTag=requested && requestedAt>=0 && !files.some(function selected(m){return m.path===requested;})?[{start:requestedAt,label:requested,path:requested}]:[];
  const tags=[...requestedTag,...files.map(function file(m){return {start:m.start,label:"@"+m.path,path:m.path};}),...skills.flatMap(function skill(s){return s.mention?[{start:s.mention.start,label:"/"+s.mention.label,path:""}]:[];})];
  for(const tag of tags.sort(function position(a,b){return a.start-b.start;})){
    if(tag.start<offset || !text.startsWith(tag.label,tag.start))continue;
    plain(tag.start);
    parts.push(interactive && tag.path?<button key={tag.start} className="text-accent underline" onClick={function open(){actions?.open({path:tag.path,resolve:tag===requestedTag[0]});}}>{tag.label}</button>:<span key={tag.start} className="bg-accent/15 text-accent">{tag.label}</span>);
    offset+=tag.label.length;
  }
  plain(text.length);return <>{parts}</>;
}
/** 新历史使用持久坐标；只有关联的旧 Skill 单列名称。 */
export function WorkPrompt({content,skills=[],files}:{content:string;skills?:SelectedSkill[];files?:FileMention[]}){
  const {quotes,prompt}=replyQuoteDisplay(content);
  return <>{quotes.length>0 && <QuoteChips quotes={quotes}/>}<span className="whitespace-pre-wrap"><PromptText interactive files={files} text={prompt} skills={skills}/></span>{skills.filter(function old(s){return !s.mention;}).map(function label(s){return <small className="ml-1 border px-1" key={s.skillRef}>{s.skillRef}</small>;})}</>;
}
