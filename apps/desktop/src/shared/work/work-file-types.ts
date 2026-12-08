/** 文件阅读与工作区比较的跨宿主只读数据。 */
export interface WorkDiffFile { unknownStats?:boolean;fileKey?:string; snapshot?:"added"|"modified"|"deleted"; filePath:string; diffText:string; added:number; removed:number }
export const gitScopes = ["Branch","Uncommitted","Unstaged"] as const;
export type GitScope = typeof gitScopes[number];
export interface GitComparison { scope:GitScope }
export interface BranchDiff { label:string; files:WorkDiffFile[] }
export interface DirectoryPage {entries:{name:string;path:string;directory:boolean}[];next?:number}
export interface FileTextResult {path:string;text:string}
