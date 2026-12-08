// 编辑与消息回放共用 UTF-16 文本坐标，普通斜杠不参与 Skill 选择。
import { Box,FileText } from "lucide-react";
import type { ReactNode } from "react";
import type { Link, Root, Text } from "mdast";
import type { VFile } from "vfile";
import { SKIP, visit } from "unist-util-visit";
import type { WorkSkillMention } from "../../src/shared/work/work-session-contract";

export type DraftMention=WorkSkillMention | {path:string;label:string;start:number};

/** 裸网址从协议开始，保留第一个空白之前的全部字符。 */
function* bareLinks(text:string){
  for(const match of text.matchAll(/https?:\/\/\S+/gi)){
    const url=match[0];
    if(URL.canParse(url))yield {start:match.index,url};
  }
}

/** 区分 GFM 自动网址与显式链接，后者保留 Markdown 自己解析的目标。 */
function isBareLink(node:Link,source:string){
  const start=node.position?.start.offset;
  return (start===undefined || /^https?:\/\//i.test(source.slice(start,start+8))) &&
    node.children.length===1 && node.children[0].type==="text" && /^https?:\/\//i.test(node.children[0].value);
}

/** 合并 GFM 单独切出的尾标点，再按与编辑镜像相同的空白边界识别网址。 */
export function remarkPromptLinks(){
  return function transform(tree:Root,file:VFile){
    const source=String(file);
    visit(tree,function normalize(node){
      if(node.type==="link" || node.type==="linkReference")return SKIP;
      if(!("children" in node))return;
      for(let index=0;index<node.children.length;index++){
        let text="",end=index;
        while(end<node.children.length){
          const child=node.children[end];
          if(child.type==="text")text+=child.value;
          else if(child.type==="link" && isBareLink(child,source))text+=child.url;
          else break;
          end++;
        }
        if(end===index)continue;
        if(!/https?:\/\//i.test(text)){index=end-1;continue;}
        const parts:(Text|Link)[]=[];
        let cursor=0;
        for(const {start,url} of bareLinks(text)){
          if(start>cursor)parts.push({type:"text",value:text.slice(cursor,start)});
          parts.push({type:"link",url,data:{hProperties:{href:url}},children:[{type:"text",value:url}]});
          cursor=start+url.length;
        }
        if(cursor<text.length)parts.push({type:"text",value:text.slice(cursor)});
        node.children.splice(index,end-index,...parts);
        index+=parts.length-1;
      }
    });
  };
}

/** 编辑镜像与 Skill 消息按相同的文本坐标绘制网址。 */
function linkText(text:string,offset:number,openLink?: (url:string)=>void){
  const parts:ReactNode[]=[];
  let cursor=0;
  for(const {start,url} of bareLinks(text)){
    parts.push(text.slice(cursor,start));
    const key="url-"+(offset+start);
    parts.push(openLink
      ? <button key={key} type="button" className="max-w-full break-words text-left text-accent underline" title={url} onClick={function navigate(){openLink(url);}}>{url}</button>
      : <span key={key} className="text-accent">{url}</span>);
    cursor=start+url.length;
  }
  parts.push(text.slice(cursor));
  return parts;
}

/** 按消息记录的位置绘制标签，跳过与正文不相符的旧记录。 */
export function SkillText({text,mentions,editing=false,openLink}:{text:string;mentions:DraftMention[];editing?:boolean;openLink?:(url:string)=>void}){
  const parts:ReactNode[]=[];
  let offset=0;
  for(const m of mentions){
    const token=("path" in m?"@":"/")+m.label;
    if(m.start<offset || !text.startsWith(token,m.start))continue;
    parts.push(...linkText(text.slice(offset,m.start),offset,openLink));
    const Icon="path" in m?FileText:Box;
    const content=<>{!editing && <Icon aria-hidden="true" className="mr-0.5 inline size-[1em] align-[-0.12em]"/>}{token}</>;
    const color=editing?"rounded bg-accent/15 text-accent":"rounded text-accent font-semibold";
    if(!editing && "path" in m && openLink){
      parts.push(<button key={m.start} type="button" title={m.path} className={color+" max-w-full break-words text-left hover:underline"} onClick={function open(){openLink(m.path.split("/").map(encodeURIComponent).join("/"));}}>{content}</button>);
    }else parts.push(<span key={m.start} className={color}>{content}</span>);
    offset=m.start+token.length;
  }
  return <>{parts}{linkText(text.slice(offset),offset,openLink)}</>;
}

/** 原生编辑替换一个连续选区，保留其前后的标签并平移后续位置。 */
export function replaceSkillRange(mentions:DraftMention[],start:number,end:number,length:number){
  return mentions.flatMap(function keep(m){
    if(m.start+m.label.length+1<=start)return [m];
    if(m.start>=end)return [{...m,start:m.start+length-(end-start)}];
    return [];
  });
}
