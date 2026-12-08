/** 普通 Work 识别明确的续做提示，供两端沿用同一 Todo 任务链。 */
/** 识别直接续做指令或指向未完事项的反问，纯原因询问保持普通问答。 */
export function continuesWork(content:string,previousText:string){
  if(/^(?:请)?继续(?:执行|上(?:一|个)任务)?[。！!]?$/u.test(content))return true;
  const action=content.match(/^(?:那)?(?:为什么不继续|请继续|继续)([\p{L}\p{N}]{2,24})[？?。！!]?$/u)?.[1];
  return !!action && previousText.includes(action);
}
