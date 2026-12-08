/** 回复后的 Edited 卡显示该轮已记账的文件和独立只读补丁。 */
import { useEffect, useState } from "react";
import { WorkDiffText } from "../../../../desktop/src/renderer/components/ui/WorkDiffText";
import type { WorkDiffFile } from "../../../../desktop/src/shared/work/work-file-types";
import type { EditDiffRecord } from "@/lib/session-store";
import { getDiffStats } from "./ToolCard";

/** 旧分叉使用已经冻结的补丁汇总，同名文件按落盘顺序保留。 */
function inheritedFiles(inherited?: EditDiffRecord[]): WorkDiffFile[] {
  const grouped = new Map<string, WorkDiffFile>();
  for (const record of inherited ?? []) {
    if (!record.filePath || !record.diff || grouped.has(record.filePath)) continue;
    const counts = getDiffStats({ text: record.diff });
    grouped.set(record.filePath, { filePath: record.filePath, diffText: record.diff, added: counts?.added ?? 0, removed: counts?.removed ?? 0,
      unknownStats: !counts || /\[diff 已截断\]|…\s*$/.test(record.diff) });
  }
  return [...grouped.values()];
}

/** 显示单个统计，缺少历史完整行数时只显示文件名。 */
function Stats({ added, removed }: { added: number; removed: number }) {
  return <span className="inline-flex shrink-0 gap-2 tabular-nums"><span className="text-success">+{added}</span><span className="text-error">−{removed}</span></span>;
}

/** 检查仅限选中回合，卡片默认露出前三个文件。 */
export default function WorkEditedCard({ url, revision, knownPaths, frozenEdits, inherited, onUndo, onChanges }: {
  url?: string; revision?: string; knownPaths?: string[]; frozenEdits?: WorkDiffFile[]; inherited?: EditDiffRecord[]; onUndo?(): void; onChanges?(): void;
}) {
  const [result, setResult] = useState<{ files?: WorkDiffFile[]; failed?: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [hover, setHover] = useState<string>();
  const [focus, setFocus] = useState<string>();
  /** 读取受信的选定回合，换轮或关闭页面时取消旧请求。 */
  function load() {
    if (!url) return;
    const controller = new AbortController();
    async function read() {
      try {
        const response = await fetch(url!, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!controller.signal.aborted) setResult(data);
      } catch {
        if (!controller.signal.aborted) setResult({ failed: true });
      }
    }
    setResult(undefined);
    void read();
    return function cancel() { controller.abort(); };
  }
  useEffect(load, [url, revision, attempt]);
  const files = url ? result?.files ?? (result?.failed ? knownPaths ?? [] : []).map(function known(filePath): WorkDiffFile {
    return { filePath, diffText: "", added: 0, removed: 0, unknownStats: true };
  }) : frozenEdits ?? inheritedFiles(inherited);
  if (!files.length) return null;
  const totals = files.reduce(function sum(counts, file) { return { added: counts.added + file.added, removed: counts.removed + file.removed }; }, { added: 0, removed: 0 });
  const selected = focus ?? hover;
  return <section aria-label="本轮文件变更" className="mt-3 border-2 border-ink bg-card text-xs">
    <div className="flex flex-wrap items-center justify-between gap-2 p-3">
      <div className="min-w-0"><strong className="break-all">Edited {files.length === 1 ? files[0].filePath.split(/[/\\]/).at(-1) : files.length + " 个文件"}</strong>
        {!files.some(function missing(file) { return file.unknownStats; }) && <div><Stats {...totals}/></div>}</div>
      <div className="flex gap-2">
        {onUndo && <button type="button" className="border border-ink px-2 py-1" onClick={onUndo}>撤销</button>}
        {onChanges && <button type="button" className="border border-ink px-2 py-1" onClick={onChanges}>查看变更</button>}
      </div>
    </div>
    {result?.failed && <p role="alert" className="px-3 pb-2">读取本轮补丁失败。 <button type="button" className="underline" onClick={function retry() { setAttempt(attempt + 1); }}>重试</button></p>}
    {(expanded ? files : files.slice(0, 3)).map(function show(file) {
      const path = file.filePath;
      return <div className="relative border-t border-ink/30" key={path} onMouseEnter={function enter() { setHover(path); }} onMouseLeave={function leave() { setHover(undefined); }}>
        <button type="button" className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-hover focus-visible:bg-hover"
          onFocus={function enter() { setFocus(path); }} onBlur={function leave() { setFocus(undefined); }}
          onKeyDown={function dismiss(event) { if (event.key === "Escape") { setHover(undefined); setFocus(undefined); } }}
          onClick={function show() { setFocus(path); }}>
          <span className="truncate" title={path}>{path}</span>{!file.unknownStats && <Stats added={file.added} removed={file.removed}/>}
        </button>
        {selected === path && file.diffText && <div role="region" aria-label={path + " 的本轮补丁"} className="absolute inset-x-3 bottom-full z-20 mx-auto max-h-64 max-w-[42rem] overflow-auto border border-ink bg-card p-1"><WorkDiffText file={file} numbered/></div>}
      </div>;
    })}
    {files.length > 3 && <button type="button" className="px-3 py-2 underline" aria-expanded={expanded} onClick={function toggle() { setExpanded(!expanded); }}>{expanded ? "收起" : "展开其余 " + (files.length - 3) + " 个文件"}</button>}
  </section>;
}
