// 识别工作区相对文件链接，并区分可预览类型和可定位交付物。
import type {Root,Link,Text,InlineCode} from "mdast";
import {SKIP,visit} from "unist-util-visit";
import {validWorkPath,workFileKind} from "../../src/shared/work/work-file-path";
/** 分离文件行号或 Markdown 标题定位，保留合法的 UTF-8 空格路径。 */
export function fileLocation(url:string){
  const match=/^([^?#]+)(?:#([^#?]+))?$/.exec(url);
  if(!match)return;
  try{
    const path=decodeURIComponent(match[1]).replace(/\\/g,"/").replace(/^\.\//,"");
    if(!validWorkPath(path) || !(workFileKind(path) || /\.[a-z0-9]{1,12}$/i.test(path)))return;
    const fragment=match[2] && decodeURIComponent(match[2]);
    const firstLine=fragment && /^L([1-9]\d*)(?:-L?[1-9]\d*)?$/i.exec(fragment);
    if(firstLine && Number.isSafeInteger(Number(firstLine[1])))return {path,line:Number(firstLine[1])};
    if(fragment && workFileKind(path)!=="markdown")return;
    return {path,section:fragment||undefined};
  }catch{}
}
/** 修复助手依据链接后的倒置空括号，并为旧的章节链接补齐可解析的位置。 */
export function remarkWorkCitations(){
  /** 取链接中的正文，也支持强调和行内代码作为链接标签。 */
  function label(node:Link["children"][number]):string{
    return "value" in node?node.value:"children" in node?node.children.map(label).join(""):"";
  }
  return function transform(root:Root){
    visit(root,"link",function citation(node,index,parent){
      if(parent && index!==undefined){
        const next=parent.children[index+1];
        if(next?.type==="text")next.value=next.value.replace(/^[ \t]*\u3011\u3010(?=[ \t]*[。．，、；！?？！.!;,]|\s*$)/u,"");
      }
      const file=fileLocation(node.url);
      if(!file || node.url.includes("#") || workFileKind(file.path)!=="markdown")return;
      const section=/§\s*(\d+(?:\.\d+)*)(?![\d.])/u.exec(node.children.map(label).join(""))?.[1];
      if(section)node.url+="#"+encodeURIComponent("§"+section);
    });
  };
}
/** 仅识别整句的文件打开指令；保留普通讲解和提问中的文件引用。 */
export function requestedWorkFile(text:string,mentions:{path:string;start:number}[]){
  const match=/^(?:请(?:帮我)?|帮我)?\s*(?:(?:在)?(?:右侧(?:文件)?面板|侧边栏)(?:中|里)?\s*)?打开\s*(.+?)\s*[。！!]?$/.exec(text.trim());
  if(!match)return;
  let name=match[1].replace(/^文件\s+(?=\S)/,"").replace(/\s*文件$/,"").trim();
  if(/^(['"\x60“《]).+(['"\x60”》])$/.test(name))name=name.slice(1,-1);
  else if(/[，。！？；]|(?:然后|并且|并解释|并分析|并修改|后解释|后分析|后修改)/.test(name))return;
  if(name.startsWith("@"))name=name.slice(1);
  const ref=mentions.find(function exact(m){return m.path===name && text.startsWith("@"+m.path,m.start);});
  if(ref)return ref.path;
  name=name.replace(/\\/g,"/").replace(/^\.\//,"");
  if(validWorkPath(name) && workFileKind(name))return name;
}
/** 只访问文字与行内代码，已有链接和围栏代码保持原样。 */
export function remarkWorkFiles(paths:string[]){
  const names=new Map<string,string|undefined>();
  for(const p of paths){const name=p.split("/").at(-1)!;names.set(name,names.has(name)?undefined:p);}
  for(const p of paths)if(p.includes("/"))names.set(p,p);
  const keys=[...names.keys()].filter(function unique(k){return !!names.get(k);}).sort(function longest(a,b){return b.length-a.length;});
  if(!keys.length)return;
  const pattern=new RegExp("(?<![\\w./\\\\-])(?:"+keys.map(function escape(k){return k.replace(/[.*+?^$(){}|[\]\\]/g,"\\$&");}).join("|")+")(?![\\w/\\\\-])","gu");
  return function transform(tree:Root){visit(tree,function match(node,index,parent){
    if(node.type==="link" || node.type==="linkReference" || node.type==="code")return SKIP;
    if(!parent || index===undefined || node.type!=="text" && node.type!=="inlineCode")return;
    const parts:(Link|Text|InlineCode)[]=[];let at=0;
    for(const hit of node.value.matchAll(pattern)){const start=hit.index!;
      if(start>at)parts.push({type:node.type,value:node.value.slice(at,start)});
      parts.push({type:"link",url:encodeURI(names.get(hit[0])!).replace(/#/g,"%23").replace(/\?/g,"%3F"),children:[{type:node.type,value:hit[0]}]});at=start+hit[0].length;
    }
    if(!at)return;
    if(at<node.value.length)parts.push({type:node.type,value:node.value.slice(at)});
    parent.children.splice(index,1,...parts);return index+parts.length;
  });};
}
