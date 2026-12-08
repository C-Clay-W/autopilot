/** Work 选文使用与 Desktop 相同的原文围栏及来源格式。 */
export interface ReplyQuote { id:string; messageId:string; text:string }
/** 按添加顺序附上来源和原文，围栏避开选文内部的同类标记，问题中的引用坐标保持原位。 */
export function quotePrompt(prompt:string,quotes:ReplyQuote[]){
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
export function replyQuoteDisplay(content:string){
  const header=/(?:^|\n\n)助手回复摘录（消息 ([\w:.-]{1,256})）\n(~{3,})\n/gi;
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

