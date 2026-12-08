/** ChatComposer.tsx — 输入区：等待输入卡片、拖拽/文件选择接线、textarea、发送/停止按钮与 Work 数据库同步提示；Composer 小图标为私有实现。 */
"use client";

import { ArrowUp, Plus } from "lucide-react";
import {WORK_SLASH_COMMANDS} from "../../../../cli/src/slash";
import type {CliAction} from "../../../../cli/src/types";
import TodoListCard from "./TodoListCard";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import {PromptText,QuoteChips} from "./WorkPrompt";
import {replyQuoteDisplay,type ReplyQuote} from "@/lib/work-prompt";
import type {SkillCatalogEntry} from "../chat-page-types";
import ChatImagePreview from "./ChatImagePreview";
import { ChatRetrievalControls } from "./ChatModeControls";
import type { UserQuestionItem } from "@autopilot-agent/presentation";
import type { ChatRetrievalMode, ToolPermissionMode } from "@autopilot-agent/core";
import { CHAT_SCOPE, sessionApiUrl } from "../conversation-target";
import { formatSize, formatSyncElapsed } from "../chat-page-helpers";
import type { ChatAttachmentView, ComposerInputActions, InputDeliveryNotice, PendingAgentInput, SelectedFile, SelectedSkill } from "../chat-page-types";
import type { WorkspaceSummary } from "../session-task-context";
import { recordWebPerformanceDiagnostic } from "@/lib/runtime-host/web-performance-diagnostics";

/** 绘制运行中发送排队或引导任务的专用 Logo，避免与停止按钮产生相同点击语义。 */
function QueueDeliveryIcon({ delivery }: { delivery: "steer" | "queue" }) {
  return <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><path d="M4 7h10M4 12h7M4 17h5" /><path d={delivery === "steer" ? "m13 9 4 3-4 3M17 12H9" : "m12 7 4 4-4 4M16 11H8"} /></svg>;
}

/** 绘制只有空输入且主任务运行时才可用的停止 Logo。 */
function StopTaskIcon() {
  return <span className="h-3 w-3 bg-ink-on-dark" aria-hidden="true" />;
}

interface ChatComposerProps {
  fileMentions?:{path:string;start:number}[];
  setFileMentions?:React.Dispatch<React.SetStateAction<{path:string;start:number}[]>>;

  contextControl?:React.ReactNode;
  quotes?:ReplyQuote[];
  setQuotes?:Dispatch<SetStateAction<ReplyQuote[]>>;
  skillCatalog?:SkillCatalogEntry[];
  setSelectedSkills?:Dispatch<SetStateAction<SelectedSkill[]>>;
  pendingInputs: PendingAgentInput[];
  cancelPendingInput: (inputId: string) => Promise<boolean>;
  setInputDelivery: (delivery: "steer" | "queue") => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  inputRef: RefObject<string>;
  inputActionsRef: RefObject<ComposerInputActions | null>;
  inputDeliveryNotice: InputDeliveryNotice | null;
  readOnlyReason: string | undefined;
  isChat: boolean;
  loading: boolean;
  submissionActivity: "answer" | "upload";
  currentRetrieval: ChatRetrievalMode;
  requestAbortRef: RefObject<AbortController | null>;
  chatAttachments: ChatAttachmentView[];
  sessionId: string;
  selectedFiles: SelectedFile[];
  setSelectedFiles: Dispatch<SetStateAction<SelectedFile[]>>;
  onOpenWorkspacePicker: () => void;
  workspace: WorkspaceSummary | undefined;
  selectedSkills: SelectedSkill[];
  getSkillDisplayName: (skillRef: string) => string;
  togglePinnedSkill: (skillRef: string) => void;
  databaseEnabled: boolean;
  onRetrievalChange: (mode: ChatRetrievalMode) => void;
  hasWorkspace: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  handleFileSelect: (e: React.ChangeEvent<HTMLInputElement>) => void;
  handleDragEnter: (e: React.DragEvent) => void;
  handleDragOver: (e: React.DragEvent) => void;
  handleDragLeave: (e: React.DragEvent) => void;
  handleDrop: (e: React.DragEvent) => void;
  pendingUserQuestion: UserQuestionItem | undefined;
  canWrite: boolean;
  handleKeyDown: (e: React.KeyboardEvent) => void;
  activeTurnId: string;
  workTodo?: import("@autopilot-agent/presentation").TodoSnapshotItem;
  handleSend: (overrideContent?: string) => Promise<void>;
  /** 空输入时的 Continue 入口：复用既有恢复动作，不另建恢复链（H2）。 */
  handleContinueTurn: (messageId: string) => Promise<void>;
  resumableMessageId?: string;
  /** 停止请求在途：右侧按钮显示忙状态，不作为发送或继续入口。 */
  stopping: boolean;
  cancelCurrentTurn: () => Promise<void>;
  databaseSyncMessage: string;
  databaseSyncing: boolean;
  databaseSyncElapsedSeconds: number;
  inputDelivery: "steer" | "queue";
}

/** Work 等待输入由独立操作区渲染，服务端确认前保留原卡并禁用该次操作。 */
function WorkPendingInputs({ pendingInputs, onAction }: { pendingInputs: PendingAgentInput[]; onAction: (pending: PendingAgentInput, action: "edit" | "switch" | "delete") => Promise<void> }) {
  const actionRef = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);

  /** 同时只提交一次待处理操作，避免两个回填结果相互覆盖。 */
  async function runAction(pending: PendingAgentInput, action: "edit" | "switch" | "delete"): Promise<void> {
    if (actionRef.current) return;
    actionRef.current = pending.inputId;
    setBusy(true);
    try { await onAction(pending, action); }
    finally { actionRef.current = null; setBusy(false); }
  }

  return <div className="mb-3 border-2 border-ink bg-bg" aria-busy={busy}>
    <div className="border-b-2 border-ink px-3 py-2 text-xs font-semibold">等待输入</div>
    {pendingInputs.map(function input(pending, index) {
      return <div key={pending.inputId} className="flex items-center gap-2 border-b border-ink px-3 py-2 text-xs last:border-b-0">
        <span className="font-semibold">{index + 1}</span>
        <span className="border border-ink px-1.5 py-0.5">{pending.delivery === "steer" ? "引导" : "排队"}</span>
        <span className="min-w-0 flex-1 truncate">{pending.delivery === "queue" ? pending.content : "已投递到当前任务"}</span>
        <span className="text-muted">附件 {pending.attachmentCount} · Skill {pending.skillCount}</span>
        <button type="button" disabled={busy} onClick={function edit() { void runAction(pending, "edit"); }} className="border border-ink px-1.5 py-0.5 hover:bg-ink hover:text-ink-on-dark disabled:opacity-50">编辑</button>
        <button type="button" disabled={busy} onClick={function switchDelivery() { void runAction(pending, "switch"); }} className="border border-ink px-1.5 py-0.5 hover:bg-ink hover:text-ink-on-dark disabled:opacity-50">切换</button>
        <button type="button" disabled={busy} onClick={function remove() { void runAction(pending, "delete"); }} className="border border-ink px-1.5 py-0.5 hover:bg-accent hover:text-ink-on-dark disabled:opacity-50">删除</button>
      </div>;
    })}
  </div>;
}

/** 渲染共享输入框，以及 Chat 附件和 Work 工具入口。 */
export default function ChatComposer({fileMentions=[],setFileMentions, contextControl,quotes=[],setQuotes,skillCatalog=[],setSelectedSkills,pendingInputs, cancelPendingInput, setInputDelivery, textareaRef, inputRef, inputActionsRef, inputDeliveryNotice, readOnlyReason, isChat, loading, submissionActivity, currentRetrieval, requestAbortRef, chatAttachments, sessionId, selectedFiles, setSelectedFiles, onOpenWorkspacePicker, workspace, selectedSkills, getSkillDisplayName, togglePinnedSkill, databaseEnabled, onRetrievalChange, hasWorkspace, fileInputRef, handleFileSelect, handleDragEnter, handleDragOver, handleDragLeave, handleDrop, pendingUserQuestion, canWrite, handleKeyDown, activeTurnId, workTodo, handleSend, handleContinueTurn, resumableMessageId, stopping, cancelCurrentTurn, databaseSyncMessage, databaseSyncing, databaseSyncElapsedSeconds, inputDelivery }: ChatComposerProps) {
  const cursor=useRef({start:0,end:0});
  const mirror=useRef<HTMLDivElement>(null);
  const [composing,setComposing]=useState(false);
  const [picker,setPicker]=useState<{start:number;end:number;query:string;skillsOnly?:boolean}>();
  const [index,setIndex]=useState(0);
  const matches=skillCatalog.filter(function match(item){return !picker?.query || (item.name+" "+item.qualifiedName+" "+(item.displayName??"")).toLowerCase().includes(picker.query.toLowerCase());});
  const [input, setInputState] = useState("");
  const commands = picker?.start===0 && !picker.skillsOnly && !selectedSkills.some(function explicit(s){return s.mention?.start===0;})
    ? WORK_SLASH_COMMANDS.filter(function match(c){return c.name.startsWith("/"+picker.query);}) : [];
  const skillOffset = commands.length;
  const optionCount = matches.length + skillOffset;
  const currentSkill = matches[index - skillOffset];
  const [previews, setPreviews] = useState<Array<{ url: string; alt: string; file: File }>>([]);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  /** 分叉导航成功后将输入焦点交给新会话。 */
  function focusFork(){
    if(canWrite && !textareaRef.current?.closest("[hidden]") && sessionId && sessionStorage.getItem("focus-fork")===sessionId){
      sessionStorage.removeItem("focus-fork");
      textareaRef.current?.focus();
    }
  }
  useEffect(focusFork,[workspace?.workspaceId,sessionId,textareaRef,canWrite]);
  const settingsUrl=!isChat && workspace?"/api/workspaces/"+encodeURIComponent(workspace.workspaceId)+"/run-settings"+(sessionId?"?sessionId="+encodeURIComponent(sessionId):""):"";
  type Model={provider:string;modelId:string;disabled?:boolean};
  type Menu={workspaceDirectory?:string;models:Model[];model?:Model;efforts:string[];effort?:string;permissionMode:ToolPermissionMode};
  const [menu,setMenu]=useState<{url:string;value:Menu}>();
  const [settingsError,setSettingsError]=useState("");
  const [saving,setSaving]=useState(false);
  const settingsGeneration=useRef(0);
  const current=menu?.url===settingsUrl?menu.value:undefined;
  const permissionMode=current?.permissionMode??"ask";
  const workspaceName = current?.workspaceDirectory?.split(/[\\/]/).filter(Boolean).at(-1) || workspace?.displayName;
  /** 切换目标时重新读取，丢弃上个会话未返回的请求。 */
  function loadMenu(){
    const generation=++settingsGeneration.current;
    setSaving(false);setSettingsError("");setFullAccessConfirmOpen(false);setMenu(undefined);
    if(settingsUrl)void fetch(settingsUrl,{cache:"no-store"}).then(async function loaded(response){
      if(!response.ok)throw new Error();
      const value:Menu=await response.json();
      if(generation===settingsGeneration.current)setMenu({url:settingsUrl,value});
    }).catch(function failed(){if(generation===settingsGeneration.current)setSettingsError("无法读取运行设置");});
    return function leave(){settingsGeneration.current++;};
  }
  useEffect(loadMenu,[settingsUrl]);
  /** 确认后立即提交单项设置，等待期间防止同一输入框提交旧配置。 */
  async function saveChoice(choice:{permissionMode:ToolPermissionMode}|{modelRef:Model}|{effort:string}){
    const generation=settingsGeneration.current;
    setSaving(true);setSettingsError("");
    try{
      const response=await fetch(settingsUrl,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(choice)});
      if(!response.ok)throw new Error();
      const value:Menu=await response.json();
      if(generation===settingsGeneration.current)setMenu({url:settingsUrl,value});
    }catch{if(generation===settingsGeneration.current)setSettingsError("设置未确认，请检查会话状态和模型支持的强度。");}
    finally{if(generation===settingsGeneration.current)setSaving(false);}
  }
  /** 待确认的放宽目标；null 表示无待确认项，收紧回每次询问不弹确认。 */
  const [fullAccessConfirmOpen, setFullAccessConfirmOpen] = useState(false);
  const permissionCancelRef = useRef<HTMLButtonElement>(null);

  /** 弹窗打开时聚焦取消按钮，关闭后焦点回到触发按钮（同 WorkspaceTrustDialog 范式）。 */
  useEffect(function focusPermissionCancelButton() {
    if (!fullAccessConfirmOpen) return;
    const trigger = document.activeElement as HTMLElement | null;
    window.requestAnimationFrame(function focusCancelButton() { permissionCancelRef.current?.focus(); });
    return function restorePermissionTrigger() { if (trigger?.isConnected) trigger.focus(); };
  }, [fullAccessConfirmOpen]);
  const formRef=useRef<HTMLDivElement>(null);
  const submitAfterFill=useRef<string|undefined>(undefined);
  const previousInputRef = useRef(input);
  /** 空输入、非运行中且存在结构化可恢复 Turn 时，右侧按钮改为继续入口。 */
  const hasText=Boolean(input.trim() || quotes.length);
  const continueReady = !isChat && !loading && !stopping && canWrite && Boolean(resumableMessageId) && !hasText && selectedFiles.length === 0;

  /** 为待发送图片维护临时地址，文件变化或卸载时释放并关闭预览。 */
  useEffect(function createDraftPreviews() {
    const images = isChat ? [] : selectedFiles.map(function createPreview(item) { return { url: item.previewUrl??URL.createObjectURL(item.file), alt: item.name, file: item.file }; });
    setPreviews(images);
    setPreviewIndex(null);
    return function releasePreviews() { images.forEach(function release(image) { URL.revokeObjectURL(image.url); }); };
  }, [isChat, selectedFiles]);

  /** 只在 Composer 子树内更新文本，并同步提交时读取的 ref。 */
  const updateInput = useCallback(function updateInput(value: string): void {
    inputRef.current = value;
    setInputState(value);
  }, [inputRef]);

  /** 在浏览器提交 Composer 子树后记录输入回显完成时刻。 */
  useLayoutEffect(function recordComposerCommit() {
    if (previousInputRef.current === input) return;
    previousInputRef.current = input;
    recordWebPerformanceDiagnostic("composer_commit", "input");
  }, [input]);

  /** 直接选择权限，仅完全访问需要额外确认。 */
  function selectPermission(next:ToolPermissionMode): void {
    if (next === "full_access") setFullAccessConfirmOpen(true);
    else void saveChoice({permissionMode:next});
  }

  useEffect(function exposeComposerInputActions() {
    inputActionsRef.current = { setInput: updateInput, workSetting,addFile(path){
      if(!canWrite || isChat)return;
      const el=textareaRef.current;if(!el)return;
      const start=el.selectionStart,end=el.selectionEnd;
      replace(start,end,"@"+path+" ");
      setFileMentions?.(function add(rows){return [...rows,{path,start}].sort(function position(a,b){return a.start-b.start;});});
    } };
    return function clearComposerInputActions() {
      if (inputActionsRef.current?.setInput === updateInput) inputActionsRef.current = null;
    };
  });

  /** 只有取消确认后才回填，并保留等待确认期间新输入的草稿。 */
  async function changeWorkPendingInput(pending: PendingAgentInput, action: "edit" | "switch" | "delete"): Promise<void> {
    const draftAtClick = inputRef.current;
    if (!(await cancelPendingInput(pending.inputId)) || action === "delete") return;
    if (!textareaRef.current?.isConnected) return;
    const draft = inputRef.current;
    const restored=replyQuoteDisplay(pending.content);
    if(restored.quotes.length)setQuotes?.(function merge(rows){return [...restored.quotes,...rows];});
    setFileMentions?.(function restore(rows){return [...(pending.fileMentions??[]),...(draft && draft!==draftAtClick?rows.map(function move(m){return {...m,start:m.start+restored.prompt.length+1};}):[])];});
    updateInput(draft && draft !== draftAtClick ? `${restored.prompt}\n${draft}` : restored.prompt);
    setInputDelivery(action === "edit" ? pending.delivery : pending.delivery === "steer" ? "queue" : "steer");
    if (!textareaRef.current.closest("[hidden]")) textareaRef.current.focus();
  }

  /** 按实际替换区间移动坐标；删除交叠标签时保留固定关联。 */
  function replace(start:number,end:number,insert:string,skill?:SkillCatalogEntry,focus=true,base=input,removed?:{start:number;label:string}){
    const next=base.slice(0,start)+insert+base.slice(end);
    setFileMentions?.(function move(rows){return rows.flatMap(function shift(original){
      const m=removed && original.start>removed.start?{...original,start:original.start-removed.label.length-1}:original;
      if(m.start+m.path.length+1<=start)return [m];
      if(m.start>=end)return [{...m,start:m.start+insert.length-end+start}];
      return [];
    });});
    if(skill || selectedSkills.some(function positioned(s){return s.mention;}))setSelectedSkills?.(function move(rows){
      const result:SelectedSkill[]=[];
      for(const original of rows){
        const row=removed && original.mention && original.mention.start>removed.start?{...original,mention:{...original.mention,start:original.mention.start-removed.label.length-1}}:original;
        if(row.skillRef===skill?.qualifiedName)continue;
        const m=row.mention;
        if(!m || m.start+m.label.length+1<=start)result.push(row);
        else if(m.start>=end)result.push({...row,mention:{...m,start:m.start+insert.length-end+start}});
        else if(row.pinned)result.push({...row,mention:undefined});
      }
      if(skill)result.push({...rows.find(function same(s){return s.skillRef===skill.qualifiedName;}),skillRef:skill.qualifiedName,mention:{start,label:skill.displayName||skill.name}});
      return result;
    });
    updateInput(next);const at=start+insert.length;cursor.current={start:at,end:at};
    if(focus)requestAnimationFrame(function restore(){const el=textareaRef.current;if(el?.value===next && !el.closest("[hidden]")){el.focus();el.setSelectionRange(at,at);}});
  }
  /** 原生编辑以选区和公共后缀确定替换边界。 */
  function edit(el:HTMLTextAreaElement,ime:boolean){
    if(isChat){updateInput(el.value);return;}
    const next=el.value,after=el.selectionStart;
    let start=Math.min(cursor.current.start,after),end=input.length-(next.length-after),tail=after;
    if(end<start || (end!==cursor.current.end && start!==end) || input.slice(0,start)!==next.slice(0,start) || input.slice(end)!==next.slice(after)){
      start=0;end=input.length;tail=next.length;
      while(start<Math.min(end,tail,after) && input[start]===next[start])start++;
      while(end>start && tail>start && input[end-1]===next[tail-1]){end--;tail--;}
    }
    replace(start,end,next.slice(start,tail),undefined,false);
    search(el,ime);
  }
  /** 仅在词首且光标后为分隔符时打开命令或 Skill 候选。 */
  function search(el:HTMLTextAreaElement,ime:boolean){
    const next=el.value,after=el.selectionStart;
    const slash=!ime && after===el.selectionEnd && (after===next.length || /\s/.test(next[after])) && /(?:^|\s)\/([\p{L}\p{N}_-]*)$/u.exec(next.slice(0,after));
    setPicker(slash?{start:after-slash[1].length-1,end:after,query:slash[1]}:undefined);setIndex(0);
  }
  /** 将已有的固定关联放进最后一次真实 textarea 选区。 */
  function insertAssociated(ref:string){
    const item=skillCatalog.find(function same(s){return s.qualifiedName===ref;});
    const el=textareaRef.current;
    if(item && el)choose(item,{start:el.selectionStart,end:el.selectionEnd});
  }
  /** 原位插入隐式关联，重复斜杠选择会移动已有标签。 */
  function choose(skill:SkillCatalogEntry,range:{start:number;end:number}|undefined=picker){
    if(!range)return;
    const existing=selectedSkills.find(function same(row){return row.skillRef===skill.qualifiedName;})?.mention;
    const token="/"+(skill.displayName||skill.name);
    if(existing){
      const left=existing.start,right=left+existing.label.length+1;
      {
        /** 移动同一 Skill 时把选区映射到移除旧标签后的正文。 */
        function adjusted(at:number){return at<=left?at:at>=right?at-right+left:left;}
        replace(adjusted(range.start),adjusted(range.end),token,skill,true,input.slice(0,left)+input.slice(right),existing);
      }
    }else replace(range.start,range.end,token,skill);
    setPicker(undefined);
  }
  /** 先提交完整文本与标签坐标，再走正常发送入口，避免带参菜单使用旧草稿。 */
  function chooseCommand(name:string,fill=false){
    if(!picker)return;
    const suffix=input.slice(picker.end);
    const needsArg=!suffix.trim() && (name==="/queue" || name==="/approve");
    const token=name+(!suffix && (needsArg || fill && !["/compact","/resume","/history","/sessions","/exit","/cancel"].includes(name))?" ":"");
    if(!fill && !needsArg){
      if(name+suffix===input){setPicker(undefined);void handleSend();return;}
      submitAfterFill.current=token+suffix;
    }
    replace(0,picker.end,token,undefined,fill || needsArg);
    setPicker(undefined);
  }
  /** React 提交补全后的附件、Skill 与文件坐标时再执行一次。 */
  function submitCompletedCommand(){
    if(submitAfterFill.current!==input)return;
    submitAfterFill.current=undefined;
    void handleSend();
  }
  useLayoutEffect(submitCompletedCommand,[input,handleSend]);
  /** 设置命令复用当前会话的模型列表、权限确认和单项保存入口。 */
  function workSetting(a:CliAction){
    setSettingsError("");
    if(a.type==="list_skills"){setPicker({start:0,end:0,query:"",skillsOnly:true});setIndex(0);textareaRef.current?.focus();return;}
    if(a.type==="select_skill"){
      const skill=skillCatalog.find(function match(s){return s.qualifiedName===a.skill;});
      if(skill)setSelectedSkills?.(function add(rows){return rows.some(function same(s){return s.skillRef===a.skill;})?rows:[...rows,{skillRef:a.skill}];});
      else setSettingsError("没有匹配的 Skill。");
      return;
    }
    if(!current || !canWrite || saving){setSettingsError("该设置当前不可用。");return;}
    if(a.type==="open_model_picker" || a.type==="open_effort_picker" || a.type==="open_permissions"){
      const label=a.type==="open_model_picker"?"会话模型":a.type==="open_effort_picker"?"思考强度":"工具权限";
      const el=formRef.current?.querySelector<HTMLSelectElement>('select[aria-label="'+label+'"]');
      if(!el || el.disabled){setSettingsError("该设置当前不可用。");return;}
      el.focus();
      try{el.showPicker?.();}catch{/* 浏览器禁止原生弹出时保留键盘选择。 */}
    }else if(a.type==="set_model"){
      const choice=current.models.find(function available(m){return !m.disabled && m.modelId===a.modelId && (!a.provider || m.provider===a.provider);});
      if(choice)void saveChoice({modelRef:{provider:choice.provider,modelId:choice.modelId}});else setSettingsError("该模型不可用。");
    }else if(a.type==="set_effort"){
      if(current.efforts.includes(a.effort))void saveChoice({effort:a.effort});else setSettingsError("该模型不支持此思考强度。");
    }else if(a.type==="set_permission_mode"){
      if(activeTurnId)setSettingsError("活动回合期间无法修改权限。");else selectPermission(a.mode);
    }
  }
  /** 组合输入和真正的选区优先交给浏览器；列表仅在行尾续号。 */
  function key(event:React.KeyboardEvent<HTMLTextAreaElement>){
    if(saving || composing || event.nativeEvent.isComposing || event.keyCode===229)return;
    const el=event.currentTarget,start=el.selectionStart,end=el.selectionEnd;
    cursor.current={start,end};
    if(!isChat && !event.ctrlKey && !event.metaKey && !event.altKey){
      if(picker && !event.shiftKey){
        if(event.key==="Escape"){event.preventDefault();event.stopPropagation();setPicker(undefined);return;}
        if(optionCount && ["ArrowDown","ArrowUp"].includes(event.key)){event.preventDefault();const next=(index+optionCount+(event.key==="ArrowDown"?1:-1))%optionCount;setIndex(next);formRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[next]?.scrollIntoView({block:"nearest"});return;}
        if (["Enter","Tab"].includes(event.key)) {
          if (commands[index]) { event.preventDefault(); chooseCommand(commands[index].name,event.key === "Tab"); return; }
          if (currentSkill) { event.preventDefault(); choose(currentSkill); return; }
        }
      }
      if(start===end && ["Backspace","Delete"].includes(event.key)){
        const at=start-(event.key==="Backspace"?1:0);
        const mention=fileMentions.find(function hit(m){return at>=m.start && at<=m.start+m.path.length;});
        if(mention){event.preventDefault();replace(mention.start,mention.start+mention.path.length+1,"");return;}
        const m=selectedSkills.find(function hits(s){return s.mention && at>=s.mention.start && at<=s.mention.start+s.mention.label.length;})?.mention;
        if(m){event.preventDefault();replace(m.start,m.start+m.label.length+1,"");setPicker(undefined);return;}
      }
      if(start===end && (event.key===" " || event.key==="Enter" && event.shiftKey)){
        const line=start===0?0:input.lastIndexOf("\n",start-1)+1;
        const eol=input.indexOf("\n",start),last=eol<0?input.length:eol;
        const before=input.slice(line,start),after=input.slice(start,last);
        if(event.key===" " && before==="1." && !after){event.preventDefault();replace(line,start,"  1. ");return;}
        const list=/^( *)(\d{1,9})\.[ \t]+(.*)$/.exec(before);
        if(event.key==="Enter" && list && !after.trim()){event.preventDefault();if(list[3].trim())replace(start,last,"\n"+list[1]+(Number(list[2])+1)+". ");else replace(line,last,"");return;}
      }
    }
    handleKeyDown(event);
  }
  return (
    <div
      ref={formRef} className="border-[3px] border-ink bg-card"
      onDragEnter={isChat ? handleDragEnter : undefined}
      onDragOver={isChat ? handleDragOver : undefined}
      onDragLeave={isChat ? handleDragLeave : undefined}
      onDrop={isChat ? handleDrop : undefined}
    >
      <div className="max-w-3xl mx-auto p-3">
        {!isChat && pendingInputs.length > 0 && <WorkPendingInputs pendingInputs={pendingInputs} onAction={changeWorkPendingInput} />}
        {inputDeliveryNotice && (
          <div className="mb-3 border-2 border-ink bg-ink/10 px-3 py-2 text-xs" role="status" aria-live="polite">
            <div className="flex items-center gap-2 font-semibold">
              <span className="text-accent">{inputDeliveryNotice.status === "started" ? "已开始执行" : "已接收"}</span>
              <span>{inputDeliveryNotice.delivery === "steer" ? "引导当前任务" : "排到下一任务"}</span>
            </div>
            <div className="mt-1 truncate text-muted">{inputDeliveryNotice.status === "started"
              ? inputDeliveryNotice.delivery === "steer" ? "已在当前任务的安全边界合并，正在执行" : "前一任务已完成，正在执行"
              : inputDeliveryNotice.delivery === "steer" ? "已保存，等待合并到当前任务的下一安全边界" : "已保存，等待前一任务结束"}</div>
          </div>
        )}
        {readOnlyReason && <p role="status" className="mb-2 border-2 border-ink p-2 text-xs">{readOnlyReason === "WORK_HISTORY_READ_ONLY" ? "此旧任务的上下文来源无法验证，仅可查看。请新建 Work 任务。" : readOnlyReason}</p>}
        {isChat && loading && submissionActivity === "upload" && currentRetrieval === "rag" && <button type="button" onClick={function cancelKnowledgeUpload() { requestAbortRef.current?.abort(); }} className="ml-3 border border-ink px-2 py-1 text-xs">取消入库</button>}
        {isChat && <p className="mb-2 text-xs text-muted">{currentRetrieval === "rag" ? "加入私有知识库，不随会话删除；可从左侧资源目录预览或删除" : "临时分析，30 天后删除"}</p>}
        {isChat && chatAttachments.length > 0 && <ul aria-label="当前对话临时附件" className="mb-2 flex flex-wrap gap-2 text-xs">{chatAttachments.map(function attachment(file) {
          return <li key={file.ref} className="border border-ink px-2 py-1"><a className="text-accent underline" href={sessionApiUrl(CHAT_SCOPE, sessionId, `/attachments/${encodeURIComponent(file.ref)}`)!} download>{file.displayName}</a> · {new Date(file.expiresAt).toLocaleDateString()} 到期</li>;
        })}</ul>}
        {selectedFiles.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-2">
            {selectedFiles.map((sf, idx) => (
              <div key={idx} className="flex items-center gap-2 px-3 py-2 border border-ink bg-card text-xs">
                {!isChat && previews[idx]?.file === sf.file && <button type="button" onClick={function openDraftPreview() { setPreviewIndex(idx); }} aria-label={`查看 ${sf.name} 大图`} className="border border-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"><img src={previews[idx].url} alt="" className="h-12 w-12 object-cover" /></button>}
                {sf.name}
                <span className="text-muted">{formatSize(sf.size)}</span>
                <button
                  type="button"
                  aria-label={`删除 ${sf.name}`}
                  onClick={function removeFile(){setSelectedFiles(function keepFiles(previous){return previous.filter(function keep(_, index){return index !== idx;});});}}
                  className="ml-1 text-muted hover:text-ink"
                >✕</button>
              </div>
            ))}
          </div>
        )}
        {isChat && <div className="mb-2 flex flex-wrap items-center gap-2"><ChatRetrievalControls mode={currentRetrieval} persisted={Boolean(sessionId || loading || chatAttachments.length)} onChange={onRetrievalChange} /></div>}
        {!isChat && settingsError && <p role="status" className="mb-2 text-xs text-error">{settingsError}</p>}

        {!isChat && stopping && (
          <p role="status" aria-live="polite" className="mb-2 border-l-4 border-accent bg-accent/10 px-3 py-2 text-xs">
            正在停止任务，等待服务端确认停止后才能继续。
          </p>
        )}

        {!isChat && activeTurnId && (hasText || selectedFiles.length > 0) && (
          <div className="mb-2 flex items-center gap-2 text-xs">
            <span>发送方式：</span>
            <span className="text-xs">{inputDelivery === "steer" ? "引导当前任务" : "排到下一任务"}</span>
          </div>
        )}

        {!isChat && workTodo?.todos.length ? <div key={workTodo.turnId} className="mb-1 max-h-[30vh] overflow-y-auto"><TodoListCard item={workTodo}/></div> : null}
        <div className={`relative border-2 border-ink bg-card ${hasWorkspace ? "" : "cursor-pointer"}`} onClick={hasWorkspace ? undefined : onOpenWorkspacePicker}>
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileSelect}
            multiple
            accept={isChat ? (currentRetrieval === "rag" ? ".txt,.md,.docx,.pdf,.xls,.xlsx,.png,.jpg,.jpeg,.webp" : ".txt,.md,.docx,.pdf,.xls,.xlsx,.png,.jpg,.jpeg,.webp,.gif") : "image/png,image/jpeg,image/webp,image/gif"}
            className="hidden"
          />
          {isChat && <button type="button" onClick={function chooseFile(){fileInputRef.current?.click();}} disabled={Boolean(pendingUserQuestion) || !canWrite} className="absolute bottom-2.5 left-3 flex size-8 items-center justify-center text-muted transition hover:bg-ink hover:text-ink-on-dark" title="选择文件" aria-label="选择文件">📎</button>}
          {quotes.length>0 && <div className="px-3 pt-3"><QuoteChips quotes={quotes} remove={function remove(id){setQuotes?.(function remaining(rows){return rows.filter(function keep(q){return q.id!==id;});});}}/></div>}
          {!isChat && selectedSkills.some(function associated(skill){return !skill.mention;}) && <div className="flex flex-wrap gap-1 px-3 pt-2">
            {selectedSkills.filter(function associated(skill){return !skill.mention;}).map(function implicit(skill){return <button key={skill.skillRef} type="button" title="在光标处插入此 Skill" className="border border-ink px-1.5 text-xs" onClick={function insert(){insertAssociated(skill.skillRef);}}>{skill.pinned?"固定":"已选"} · {getSkillDisplayName(skill.skillRef)}</button>;})}
          </div>}
          {picker && <div id="work-skill-candidates" role="listbox" aria-label={commands.length ? "选择命令或 Skill" : "选择 Skill"} className="max-h-48 overflow-auto border bg-card">
          {commands.map(function option(c,i){return <button key={c.name} id={"work-command-option-"+i} role="option" aria-selected={index===i} type="button" className="block w-full px-2 text-left aria-selected:bg-accent/15" onMouseDown={function stay(e){e.preventDefault();}} onClick={function pick(){chooseCommand(c.name);}}>命令 · {c.usage}</button>;})}
          {matches.map(function option(s,i){
            const selected=selectedSkills.find(function same(row){return row.skillRef===s.qualifiedName;});
            return <div key={s.qualifiedName} className="flex"><button id={"work-skill-option-"+i} role="option" aria-selected={i+skillOffset===index} type="button" className="min-w-0 flex-1 px-2 text-left aria-selected:bg-accent/15" onMouseDown={function stay(e){e.preventDefault();}} onClick={function pick(){choose(s);}}>{s.displayName||s.name}</button>
              <button type="button" aria-label={(selected?.pinned?"取消固定 ":"固定 ")+(s.displayName||s.name)} onMouseDown={function stay(e){e.preventDefault();}} onClick={function pin(){
                if(!selected?.pinned && !selected?.mention)choose(s);
                else {replace(picker.start,picker.end,"");setPicker(undefined);}
                togglePinnedSkill(s.qualifiedName);
              }}>{selected?.pinned?"取消固定":"固定"}</button></div>;
          })}{!optionCount && <span className="px-2 text-xs">没有匹配的 Skill</span>}</div>}
          <div className="relative">{!isChat && !composing && <div aria-hidden="true" ref={mirror} className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-3 py-3 text-sm [scrollbar-gutter:stable]"><PromptText files={fileMentions} text={input} skills={selectedSkills}/></div>}
          <textarea
            aria-controls={picker?"work-skill-candidates":undefined} aria-autocomplete={isChat?undefined:"list"} aria-activedescendant={picker ? commands[index] ? "work-command-option-"+index : currentSkill ? "work-skill-option-"+(index-skillOffset) : undefined : undefined}
            ref={textareaRef}
            rows={1}
            value={input}
            disabled={!canWrite}
            onChange={(e) => {
              recordWebPerformanceDiagnostic("input_event", "input");
              edit(e.currentTarget,(e.nativeEvent as InputEvent).isComposing);
            }}
            onBeforeInput={function capture(e){cursor.current={start:e.currentTarget.selectionStart,end:e.currentTarget.selectionEnd};}} onKeyDown={key} onSelect={function remember(e){cursor.current={start:e.currentTarget.selectionStart,end:e.currentTarget.selectionEnd};}}
            onCompositionStart={function start(){setComposing(true);setPicker(undefined);}} onCompositionEnd={function end(e){setComposing(false);search(e.currentTarget,false);}}
            onScroll={function sync(e){if(mirror.current)mirror.current.scrollTop=e.currentTarget.scrollTop;}}
            onBlur={function close(){setPicker(undefined);}}
            onPaste={function pasteWorkImages(event) {
              if (isChat || !canWrite) return;
              const images = Array.from(event.clipboardData.items).filter(function isImage(item) { return item.kind === "file" && /^image\/(png|jpeg|webp|gif)$/.test(item.type); }).map(function getImage(item) { return item.getAsFile(); }).filter(function hasImage(file): file is File { return file !== null; });
              if (images.length === 0) return;
              event.preventDefault();
              setSelectedFiles(function appendImages(previous) { return [...previous, ...images.map(function toSelectedFile(file, index) {
                const extension = file.type === "image/jpeg" ? "jpg" : file.type.slice("image/".length);
                const named = /\.(png|jpe?g|webp|gif)$/i.test(file.name) ? file : new File([file], `clipboard-${Date.now()}-${index}.${extension}`, { type: file.type });
                return { name: named.name, size: named.size, file: named };
              })]; });
              const text = event.clipboardData.getData("text/plain");
              if (text) {
                const start = event.currentTarget.selectionStart;
                const end = event.currentTarget.selectionEnd;
                replace(start,end,text);
              }
            }}
            placeholder={!hasWorkspace ? "请先选择并信任工作区" : !canWrite ? "当前会话暂不可发送" : isChat ? "聊天、讨论或头脑风暴…" : "描述需要完成的任务…"}
            aria-label={isChat ? "Chat 消息" : "Work 任务"}
            className={"relative block min-h-[45px] max-h-[200px] w-full resize-none py-3 outline-none text-sm bg-transparent [field-sizing:content] [scrollbar-gutter:stable] "+(isChat ? "px-12 " : "px-3 ")+(!isChat && !composing?"text-transparent caret-ink placeholder:text-muted":"")}
          /></div>
          <div className={isChat ? "" : "flex min-w-0 flex-wrap items-center justify-end gap-1 px-2 pb-2"}>
          {!isChat && <>
          <div className="mr-auto flex min-w-0 items-center gap-1">
            <button type="button" aria-label="添加图片" title="添加图片" className="grid size-7 shrink-0 place-items-center rounded-full text-muted hover:bg-hover hover:text-ink disabled:opacity-50" disabled={Boolean(pendingUserQuestion) || !canWrite} onClick={function openImages(){fileInputRef.current?.click();}}><Plus size={17} aria-hidden="true" /></button>
            <button type="button" data-workspace-chip aria-label={workspaceName ? `选择工作区，当前为 ${workspaceName}` : "选择工作区"} aria-haspopup="dialog" className="max-w-36 truncate rounded-md px-1 text-xs text-muted hover:bg-hover hover:text-ink" onClick={function chooseWorkspace(event){event.stopPropagation();onOpenWorkspacePicker();}}>{workspaceName || "选择工作区"}</button>
          </div>
          <div className="inline-flex shrink-0 items-center gap-1">{contextControl}<select aria-label="工具权限" className="h-7 min-w-0 border-2 border-ink bg-card text-xs" value={permissionMode} disabled={!current || saving || !canWrite || !!activeTurnId} onChange={function choose(event){selectPermission(event.target.value as ToolPermissionMode);}}>
            <option value="ask">每次询问</option><option value="auto_approve">为我审批</option><option value="full_access">完全访问</option>
          </select></div>
          <select aria-label="会话模型" className="h-7 min-w-0 max-w-48 truncate border-2 border-ink bg-card text-xs" disabled={!current?.models.length || saving || !canWrite} value={current?.model?JSON.stringify([current.model.provider,current.model.modelId]):""} onChange={function select(event){const [provider,modelId]=JSON.parse(event.target.value) as [string,string];void saveChoice({modelRef:{provider,modelId}});}}>
            <option disabled value="">模型</option>{current?.models.map(function option(model){const id=JSON.stringify([model.provider,model.modelId]);return <option key={id} value={id} disabled={model.disabled}>{model.provider}/{model.modelId}</option>;})}
          </select>
          <select aria-label="思考强度" className="h-7 min-w-0 border-2 border-ink bg-card text-xs" disabled={!current?.efforts.length || saving || !canWrite} value={current?.effort??""} onChange={function select(event){void saveChoice({effort:event.target.value});}}>
            <option disabled value="">供应商默认</option>{current?.efforts.map(function option(effort){return <option key={effort}>{effort}</option>;})}
          </select>
          </>}
          <button
            type="button"
            onClick={() => {
              if (pendingUserQuestion || stopping) return;
              if (!isChat && activeTurnId && (hasText || selectedFiles.length > 0)) {
                void handleSend();
                return;
              }
              if (loading) {
                void cancelCurrentTurn();
                return;
              }
              // 空输入且存在结构化可恢复 Turn 时，复用既有 Continue 动作（H2）。
              if (continueReady && resumableMessageId) {
                void handleContinueTurn(resumableMessageId);
                return;
              }
              void handleSend();
            }}
            disabled={saving || !canWrite || Boolean(pendingUserQuestion && !input.startsWith("/")) || stopping || (loading ? !activeTurnId : (!hasText && selectedFiles.length === 0 && !continueReady))}
            className={`${isChat ? "absolute right-2 top-1/2 size-9 -translate-y-1/2" : "size-7 shrink-0 rounded-full"} flex items-center justify-center transition ${
              stopping
                ? "bg-muted text-ink-on-dark cursor-not-allowed"
                : !isChat && activeTurnId && (hasText || selectedFiles.length > 0)
                ? "bg-accent text-ink-on-dark hover:bg-ink"
                : loading && activeTurnId
                ? "bg-accent text-ink-on-dark hover:bg-ink"
                : ((hasText || selectedFiles.length > 0) && !loading) || continueReady
                ? "bg-accent text-ink-on-dark hover:bg-ink"
                : "bg-muted text-ink-on-dark cursor-not-allowed"
            }`}
            aria-label={stopping ? "正在停止任务" : continueReady ? "继续执行未完成的任务" : !isChat && activeTurnId && (hasText || selectedFiles.length > 0) ? (inputDelivery === "steer" ? "发送引导任务" : "发送排队任务") : loading && activeTurnId ? "停止当前任务" : loading ? (submissionActivity === "upload" ? "正在上传附件" : "任务正在启动") : "发送消息"}
            title={stopping ? "正在停止任务，等待服务端确认后才能继续" : continueReady ? "继续执行未完成的任务" : !isChat && activeTurnId && (hasText || selectedFiles.length > 0) ? (inputDelivery === "steer" ? "发送引导任务" : "发送排队任务") : loading ? (activeTurnId ? "停止当前任务" : submissionActivity === "upload" ? "正在上传附件" : "任务正在启动") : "发送消息"}
          >
            {stopping ? <StopTaskIcon /> : continueReady ? "↻" : !isChat && activeTurnId && (hasText || selectedFiles.length > 0) ? <QueueDeliveryIcon delivery={inputDelivery} /> : loading ? <StopTaskIcon /> : isChat ? "➤" : <ArrowUp size={16} aria-hidden="true" />}
          </button></div>
        </div>
        {!isChat && (databaseEnabled || databaseSyncMessage) && (
          <div className="mt-2 border-l-4 border-accent bg-accent/10 px-3 py-2 text-xs">
            {databaseEnabled && <span>深度搜索已开启：后续问题会搜索已配置的数据库。</span>}
            {databaseSyncing ? (
              <div className={databaseEnabled ? "mt-2" : ""}>
                <div className="flex items-center justify-between gap-3 font-semibold">
                  <span>正在同步已配置数据库的本地快照</span>
                  <span className="text-accent">已等待 {formatSyncElapsed(databaseSyncElapsedSeconds)}</span>
                </div>
                <div className="mt-2 h-1 overflow-hidden bg-ink/10">
                  <div className="h-full w-1/3 bg-accent animate-pulse" />
                </div>
                <p className="mt-2 text-muted">服务器正在读取已批准的两张表、生成 SQLite 快照与必要语义索引。当前接口未提供真实表级百分比，因此不会显示虚假进度。</p>
              </div>
            ) : databaseSyncMessage && <span className={databaseEnabled ? "ml-2 text-muted" : "text-muted"}>{databaseSyncMessage}</span>}
          </div>
        )}
        <p className="text-center text-xs text-muted mt-2">
          AI 可能会出错，请核实重要信息。
        </p>
        <ChatImagePreview
          selectedImage={previewIndex === null ? null : previews[previewIndex] ?? null}
          setSelectedImage={function closeDraftPreview() { setPreviewIndex(null); }}
          position={previewIndex === null ? undefined : `${previewIndex + 1} / ${previews.length}`}
          onPrevious={previews.length > 1 ? function previousDraftImage() { setPreviewIndex(function previous(index) { return index === null ? null : (index + previews.length - 1) % previews.length; }); } : undefined}
          onNext={previews.length > 1 ? function nextDraftImage() { setPreviewIndex(function next(index) { return index === null ? null : (index + 1) % previews.length; }); } : undefined}
        />
      </div>
      {fullAccessConfirmOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-ink/80 p-6" role="dialog" aria-modal="true" aria-labelledby="permission-confirm-title" onKeyDown={function confirmEscape(event: React.KeyboardEvent<HTMLElement>) { if (event.key === "Escape") { event.preventDefault(); setFullAccessConfirmOpen(false); } }}>
          <section className="w-full max-w-md border-[3px] border-ink bg-card p-5 shadow-[6px_6px_0_var(--ink)]">
            <p className="text-[10px] uppercase tracking-widest text-error">工具权限</p>
            <h2 id="permission-confirm-title" className="mt-1 text-lg font-bold">确认开启完全访问</h2>
            <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm leading-6">
              <li>Agent 可以读取、修改或删除计算机中的任何文件，不限于当前工作区目录。</li>
              <li>Agent 可以执行任意命令与脚本，包括联网下载、安装软件或对外发送数据。</li>
              <li>除少量硬拒绝安全规则外，所有工具操作不再逐条请求你的确认。</li>
              <li>请仅在完全信任的本地工作区开启；随时可切回「每次询问」收紧权限。</li>
            </ol>
            <div className="mt-5 flex justify-end gap-2">
              <button ref={permissionCancelRef} type="button" onClick={function cancelPermission() { setFullAccessConfirmOpen(false); }} className="border-2 border-ink px-3 py-2 text-sm hover:bg-ink hover:text-ink-on-dark">取消</button>
              <button type="button" onClick={function confirmPermission() { void saveChoice({permissionMode:"full_access"}); setFullAccessConfirmOpen(false); }} className="border-2 border-accent bg-accent px-3 py-2 text-sm font-semibold text-ink-on-dark hover:border-ink hover:bg-ink">开启完全访问</button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
