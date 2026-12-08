/** 聊天后代只取得所属面板的打开、定位和查看所选轮次能力。 */
import {createContext} from "react";
import type {WorkFileLocation} from "../../../../desktop/src/renderer/browser/WorkFiles";
export type FileMention={path:string;start:number};
export const WorkFileActions=createContext<{
  open(location:WorkFileLocation):void;reveal(path:string):void;changes(turn:string):void;undo?(turn:string):void;
}|null>(null);
