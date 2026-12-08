// Desktop 任务列表与日志共用原生模态窗口的一个滚动区。
import {useEffect,useRef,useState} from "react";
import {Button} from "../../src/renderer/components/ui/button";
import type {WorkSessionBridge,WorkResults} from "../../src/shared/work/work-session-contract";

type Target={workspaceId:string;sessionId:string};
type Output=WorkResults["jobOutput"];

/** 每个展开项拥有自己的双游标，卸载即释放轮询并丢弃在途结果。 */
function JobLog({host,target,id}:{host:WorkSessionBridge;target:Target;id:string}){
  const [text,setText]=useState("正在读取…");
  const [error,setError]=useState("");
  function observe(){
    let live=true,timer:ReturnType<typeof setTimeout>,previous:Output|undefined;
    const logs={stdout:"",stderr:""};
    async function read(){
      try{
        const next=await host.request({op:"jobOutput",...target,id,...(previous?{stdoutCursor:previous.stdout.nextCursor,stderrCursor:previous.stderr.nextCursor}:{})});
        if(!live)return;
        let more=false;
        for(const key of ["stdout","stderr"] as const){
          const stream=next[key];
          const prefix=stream.resetRequired?"":logs[key];
          logs[key]=prefix+(stream.gap?"\n…较早输出不可用…\n":"")+stream.text;
          if(logs[key].length>131072)logs[key]="…仅显示最近输出…\n"+logs[key].slice(-131000);
          more||=stream.truncated && stream.nextCursor!==previous?.[key].nextCursor;
        }
        previous=next;setText([logs.stdout,logs.stderr].filter(Boolean).join("\n") || "暂无输出");setError("");
        if(more || ["starting","running","stopping"].includes(next.status))timer=setTimeout(read,more?0:1000);
      }catch{if(live){setError("读取输出失败，正在重试");timer=setTimeout(read,2000);}}
    }
    void read();return function close(){live=false;clearTimeout(timer);};
  }
  useEffect(observe,[host,target.workspaceId,target.sessionId,id]);
  return <>{error && <p role="status">{error}</p>}<pre className="whitespace-pre-wrap break-all text-xs">{text}</pre></>;
}

/** 确认、提交与错误状态绑定单行；宿主再次核对归属及可停止状态。 */
function JobRow({job,selected,toggle,host,target}:{job:WorkResults["jobs"][number];selected:boolean;toggle():void;host:WorkSessionBridge;target:Target}){
  const [confirm,setConfirm]=useState(false),[pending,setPending]=useState(false),[error,setError]=useState("");
  const lock=useRef(false);
  async function stop(){
    if(!job.canStop || lock.current)return;
    lock.current=true;setPending(true);setError("");
    try{await host.request({op:"stopJob",...target,id:job.jobId});}
    catch{lock.current=false;setPending(false);setError("停止失败，可重试");}
    finally{setConfirm(false);}
  }
  const seconds=job.startedAt===undefined?undefined:Math.max(0,Math.floor(((job.finishedAt??Date.now())-job.startedAt)/1000));
  return <li className="space-y-2 border-b border-border py-3">
    <p className="break-all text-sm">Job {job.jobId} · {job.status}{seconds!==undefined && " · "+seconds+" 秒"}</p>
    <Button variant="ghost" aria-expanded={selected} onClick={toggle}>{selected?"收起输出":"查看输出"}</Button>
    {job.canStop && <><Button variant="outline" disabled={pending} onClick={function request(){if(confirm)void stop();else setConfirm(true);}}>{pending?"正在停止":confirm?"确认停止":"停止任务"}</Button>{confirm && !pending && <Button variant="ghost" onClick={function cancel(){setConfirm(false);}}>取消</Button>}</>}
    {error && <p role="alert">{error}</p>}{selected && <JobLog id={job.jobId} host={host} target={target}/>}
  </li>;
}

/** 用文档级标记桥接 ShadowRoot 内的弹层状态，宿主据此收起原生网页视图。 */
function markOverlay(open:boolean){if(open)document.documentElement.dataset.workOverlay="true";else delete document.documentElement.dataset.workOverlay;}
/** showModal 在插件 ShadowRoot 中保留主题、焦点约束和原生 Escape 行为。 */
export function WorkJobsDialog({jobs,host,target}:{jobs:WorkResults["jobs"];host:WorkSessionBridge;target:Target}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [open,setOpen]=useState(false),[selected,setSelected]=useState<string>();
  function show(){if(!dialog.current)return;dialog.current.showModal();setOpen(true);markOverlay(true);}
  function close(){setOpen(false);setSelected(undefined);markOverlay(false);}
  /** 切换会话等卸载场景补发关闭，避免宿主保持隐藏。 */
  useEffect(function watch(){return function leave(){markOverlay(false);};},[]);
  return <><Button variant="ghost" onClick={show}>后台任务 · {jobs.length}</Button>
    <dialog ref={dialog} onClose={close} aria-label="后台任务" className="fixed inset-0 m-auto max-h-[80vh] w-[min(38rem,90vw)] overflow-hidden rounded-lg border border-border bg-surface p-0 text-ink backdrop:bg-bg/60">
      <div className="flex max-h-[80vh] flex-col"><header className="flex shrink-0 items-center justify-between border-b border-border px-4 py-2"><strong>后台任务</strong><Button variant="ghost" onClick={function dismiss(){dialog.current?.close();}}>关闭</Button></header>
      <ul className="min-h-0 overflow-y-auto px-4">{jobs.map(function row(job){return <JobRow key={job.jobId} job={job} host={host} target={target} selected={open && selected===job.jobId} toggle={function select(){setSelected(selected===job.jobId?undefined:job.jobId);}}/>;})}</ul></div>
    </dialog></>;
}
