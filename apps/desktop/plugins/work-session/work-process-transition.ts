/** 切换活动步骤时复用同一段旧标题淡出时序，两端各自绘制文字和位置。 */
import { useLayoutEffect, useRef, useState } from "react";

/** 活动标题变化后，短暂返回上一条供 CSS 淡出。 */
export function useWorkProcessTransition(label: string, running: boolean) {
  const previous=useRef(label);
  const [leaving,setLeaving]=useState("");
  /** 切换时旧命令先淡出，新命令在原行从左向右显现。 */
  function transition(){
    const old=previous.current;previous.current=label;
    setLeaving(running && old!==label?old:"");
    const timer=setTimeout(function done(){setLeaving("");},120);
    return function clear(){clearTimeout(timer);};
  }
  useLayoutEffect(transition,[label,running]);
  return leaving;
}
