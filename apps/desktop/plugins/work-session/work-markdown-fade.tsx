/** 两端 Work 复用的 Markdown 渐显，只标记本次追加的可见文字。 */
import { useLayoutEffect, useRef } from "react";

/** 新文本按其到达时刻播放剩余淡入时长；解析重排后仍延续同一段进度。 */
export function FadingSpan({node,children,...props}:{node?:import("hast").Element;children?:import("react").ReactNode}){
  const span=useRef<HTMLSpanElement>(null);
  const start=Number(node?.properties["data-work-start"]);
  function fade(){
    const el=span.current,age=performance.now()-start;
    if(!el?.animate || !Number.isFinite(age) || age>=320 || matchMedia("(prefers-reduced-motion: reduce)").matches)return;
    const animation=el.animate([{opacity:.12},{opacity:1}],{duration:320,easing:"ease-out"});
    animation.currentTime=Math.max(0,age);
    return function finish(){animation.cancel();};
  }
  useLayoutEffect(fade,[start]);
  return <span {...props} ref={span}>{children}</span>;
}
/** 解析后跟踪已读前缀，Markdown 重排时按同一批时间延续动效。 */
export function useWorkMarkdownFade(streaming: boolean) {
  type Batch={start:number;end:number;at:number};
  const previous=useRef({visible:"",batches:[] as Batch[]});
  const now=performance.now();
  const snapshot={visible:"",batches:[] as Batch[]};
  /** Markdown 生成 HTML 树后按可见文字定位新增段，不修改链接、列表及代码结构。 */
  function fadeText(){
    return function transform(tree:import("hast").Root){
      const leaves:{parent:import("hast").Root|import("hast").Element;node:import("hast").Text}[]=[];
      function collect(parent:import("hast").Root|import("hast").Element){
        for(const node of parent.children){
          if(node.type==="text"){leaves.push({parent,node});snapshot.visible+=node.value;}
          else if(node.type==="element")collect(node);
        }
      }
      snapshot.visible="";collect(tree);
      if(!streaming)return;
      const old=previous.current;
      let common=0;
      while(common<old.visible.length && common<snapshot.visible.length && old.visible[common]===snapshot.visible[common])common++;
      snapshot.batches=old.batches.filter(function recent(b){return b.end<=common && now-b.at<320;});
      if(common<snapshot.visible.length)snapshot.batches.push({start:common,end:snapshot.visible.length,at:now});
      let offset=0;
      for(const {node,parent} of leaves){
        const end=offset+node.value.length;
        const parts:import("hast").ElementContent[]=[];
        let pos=offset;
        for(const batch of snapshot.batches){
          const start=Math.max(offset,batch.start),stop=Math.min(end,batch.end);
          if(start>=stop)continue;
          if(start>pos)parts.push({type:"text",value:node.value.slice(pos-offset,start-offset)});
          parts.push({type:"element",tagName:"span",properties:{"data-work-start":batch.at},children:[{type:"text",value:node.value.slice(start-offset,stop-offset)}]});pos=stop;
        }
        if(parts.length){
          if(pos<end)parts.push({type:"text",value:node.value.slice(pos-offset)});
          parent.children.splice(parent.children.indexOf(node),1,...parts);
        }
        offset=end;
      }
    };
  }
  function remember(){previous.current=snapshot;}
  useLayoutEffect(remember);
  return fadeText;
}
