/**
 * Node CheckpointStore：在显式 stateRoot/checkpoints 下追加 checkpoint 审计记录。
 */

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { AgentCheckpoint, CheckpointStore } from "@autopilot-agent/core";
import { appendJsonLine, atomicReplace, safeFilePath, withFileLock } from "../file-utils";
import { ensureNodeStateRoot, getNodeStatePaths } from "../state-root";
import type { NodeStoreOptions } from "../types";

/** 创建基于共享状态根的 CheckpointStore。 */
export function createNodeCheckpointStore(options: NodeStoreOptions): CheckpointStore {
  const paths = getNodeStatePaths(options.stateRoot);
  const latestCache = new Map<string, { signature: string; checkpoint: AgentCheckpoint | null; baseHash?:string; bytes: number }>();
  let cacheBytes = 0;

  /** 每次锁内核对文件身份、尺寸及纳秒时间；替换/截断/外部同尺寸写入都使缓存失效。 */
  function signature(target: string): string {
    try {
      const stat = fs.statSync(target, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw error;
    }
  }

  /** 同时核对正文和元数据，避免读到另一个进程更新前的副本。 */
  function cacheSignature(target:string):string { return signature(target)+"|"+signature(target+".meta"); }

  /** 写入及任何读取失败立即清除此Session，绝不回退到旧值。 */
  function invalidate(key: string): void {
    const previous = latestCache.get(key);
    if (previous) cacheBytes -= previous.bytes;
    latestCache.delete(key);
  }

  /** 同一Session的最新及历史Turn缓存随写入一起失效。 */
  function invalidateSession(sessionId: string): void {
    for (const key of latestCache.keys()) if (JSON.parse(key)[0] === sessionId) invalidate(key);
  }

  /** 在同一把文件锁内发布刚提交的快照；其他进程追加后签名变化即重读。 */
  function appendCheckpoint(sessionId: string, checkpoint: AgentCheckpoint): void {
    const target = filePath(sessionId);
    const line = JSON.stringify(checkpoint);
    const stored=JSON.parse(line) as AgentCheckpoint;
    const prior=latestCache.get(JSON.stringify([sessionId,null]));
    // 仅同一未被外部修改的运行快照可复用正文；暂停、终态及新的工具恢复点总是完整追加。
    let metadataOnly=false;
    if(stored.status==="running" && prior?.baseHash && prior.checkpoint?.status==="running" && prior.signature===cacheSignature(target)){
      const {lease,contextUsage,...content}=stored;
      const {lease:previousLease,contextUsage:previousUsage,...oldContent}=prior.checkpoint;
      if(isDeepStrictEqual(content,oldContent)){
        if(isDeepStrictEqual(lease,previousLease) && isDeepStrictEqual(contextUsage,previousUsage))return;
        atomicReplace(target+".meta",JSON.stringify({baseHash:prior.baseHash,baseSize:fs.statSync(target).size,turnId:stored.turnId,lease,contextUsage}));
        metadataOnly=true;
      }
    }
    invalidateSession(sessionId);
    if(!metadataOnly)appendJsonLine(target, line);
    const bytes = Buffer.byteLength(line);
    if (bytes > 8 * 1024 * 1024) return;
    const baseHash=metadataOnly?prior!.baseHash:createHash("sha256").update(line).digest("hex");
    while (latestCache.size >= 8 || cacheBytes + bytes > 8 * 1024 * 1024) invalidate(latestCache.keys().next().value!);
    latestCache.set(JSON.stringify([sessionId,null]),{signature:cacheSignature(target),checkpoint:stored,baseHash,bytes});
    cacheBytes+=bytes;
  }

  /** 显式诊断只记录本次实际扫描的字节与耗时，不含路径或正文。 */
  function recordScan(bytes:number,started:number) {
    if(process.env.AUTOPILOT_PERF_DIAGNOSTICS!=="1")return;
    const key=Symbol.for("autopilot.performanceDiagnostics");
    const shared=globalThis as typeof globalThis & Record<symbol,unknown[]>;
    (shared[key]??=[]).push({version:1,point:"checkpoint_scan",eventType:"read",monotonicMs:performance.now(),durationMs:performance.now()-started,bytes});
  }

  /** 确保存储目录存在并校验状态 schema。 */
  function ensureDir(): void {
    const state = ensureNodeStateRoot(paths.root);
    fs.mkdirSync(state.checkpointsDir, { recursive: true });
  }

  /** 返回指定 Session checkpoint 文件的安全路径。 */
  function filePath(sessionId: string): string {
    return safeFilePath(paths.checkpointsDir, sessionId, ".jsonl");
  }

  /** 逐行异步审计，只保留目标Turn最后记录；每条大JSON之后让出主线程。 */
  async function readCheckpoint(sessionId: string, turnId?: string): Promise<AgentCheckpoint | null> {
    const target = filePath(sessionId);
    const key = JSON.stringify([sessionId, turnId ?? null]);
    try {
      const before = cacheSignature(target);
      const latestKey=JSON.stringify([sessionId,null]);
      const latest=latestCache.get(latestKey);
      const cachedKey=turnId && latest?.signature===before && latest.checkpoint?.turnId===turnId ? latestKey:key;
      const cached = latestCache.get(cachedKey);
      if (cached?.signature === before) {
        latestCache.delete(cachedKey); latestCache.set(cachedKey, cached);
        return structuredClone(cached.checkpoint);
      }
      invalidate(key);
      let checkpoint: AgentCheckpoint | null = null;
      let bytes = 0, latestLine="";
      const corrupted: number[] = [];
      if (signature(target) !== "missing") {
        const started=performance.now();
        const input = fs.createReadStream(target, { encoding: "utf8", highWaterMark: 64 * 1024 });
        const lines = createInterface({ input, crlfDelay: Infinity });
        let readError: Error | undefined;
        /** 底层读取错误关闭迭代器并在审计结束后拒绝，不把部分记录当成功。 */
        function failRead(error: Error): void { readError = error; lines.close(); }
        input.on("error", failRead);
        let lineNumber = 0;
        try {
          for await (const line of lines) {
            lineNumber++;
            if (!line) continue;
            try {
              const value = JSON.parse(line) as AgentCheckpoint;
              if (!turnId || value?.turnId === turnId) { checkpoint = value; latestLine=line; bytes = Buffer.byteLength(line, "utf8"); }
            } catch { corrupted.push(lineNumber); }
            await new Promise<void>(function yieldParsing(resolve) { setImmediate(resolve); });
          }
          if (readError) throw readError;
          recordScan(input.bytesRead,started);
        } finally { lines.close(); input.destroy(); input.off("error", failRead); }
      }
      const baseHash=latestLine?createHash("sha256").update(latestLine).digest("hex"):undefined;
      if(checkpoint && signature(target+".meta")!=="missing"){
        const meta=JSON.parse(fs.readFileSync(target+".meta","utf8"));
        if(meta.turnId===checkpoint.turnId && meta.baseHash===baseHash && meta.baseSize===fs.statSync(target).size){
          checkpoint={...checkpoint,lease:meta.lease,contextUsage:meta.contextUsage};
        }
      }
      if (corrupted.length) console.warn(`[DURABLE_JSONL_CORRUPTED] file=${path.basename(target)} records=${corrupted.length} lines=${corrupted.join(",")}`);
      if (!corrupted.length && before === cacheSignature(target) && bytes <= 8 * 1024 * 1024) {
        while (latestCache.size >= 8 || cacheBytes + bytes > 8 * 1024 * 1024) invalidate(latestCache.keys().next().value!);
        latestCache.set(key, { signature: before, checkpoint, baseHash, bytes }); cacheBytes += bytes;
        return structuredClone(checkpoint);
      }
      return checkpoint;
    } catch (error) { invalidate(key); throw error; }
  }

  return {
    /** 正向扫描一次追加日志。后续同轮手动压缩保留旧 lease，不能覆盖第一份完成记录。 */
    async readForkBoundaries(sessionId) {
      const target=filePath(sessionId);
      return withFileLock(target,async function readBoundaries(){
        const items=new Map<string,{initial?:AgentCheckpoint;completed?:AgentCheckpoint}>();
        if(!fs.existsSync(target))return items;
        const input=fs.createReadStream(target,{encoding:"utf8"});
        const lines=createInterface({input,crlfDelay:Infinity});
        try {
          for await(const line of lines){
            if(!line)continue;
            const cp=JSON.parse(line) as AgentCheckpoint;
            const item=items.get(cp.turnId)??{};
            if(cp.status==="running" && !item.initial)item.initial={...cp,messages:cp.messages.slice(-1)};
            if(cp.status==="completed")item.completed??=cp;
            items.set(cp.turnId,item);
          }
        } finally { lines.close();input.destroy(); }
        return items;
      });
    },

    async getLatest(sessionId: string): Promise<AgentCheckpoint | null> {
      ensureDir();
      return withFileLock(filePath(sessionId), () => readCheckpoint(sessionId));
    },

    async getByTurn(sessionId: string, turnId: string): Promise<AgentCheckpoint | null> {
      ensureDir();
      return withFileLock(filePath(sessionId), () => readCheckpoint(sessionId, turnId));
    },

    async save(sessionId: string, checkpoint: AgentCheckpoint): Promise<void> {
      ensureDir();
      await withFileLock(filePath(sessionId), () => {
        appendCheckpoint(sessionId, checkpoint);
      });
    },

    async recoverStale(sessionId: string, now: number, staleAfterMs: number): Promise<AgentCheckpoint | null> {
      ensureDir();
      return withFileLock(filePath(sessionId), async function recover() {
        const latest = await readCheckpoint(sessionId);
        if (!latest) return null;
        if (latest.status !== "running" || !latest.lease || now - latest.lease.heartbeatAt <= staleAfterMs) return latest;
        const recovered: AgentCheckpoint = {
          ...latest,
          status: "interrupted_recoverable",
          interruptionReason: "stale_lease",
        };
        appendCheckpoint(sessionId, recovered);
        return recovered;
      });
    },

    async deleteBySession(sessionId: string): Promise<void> {
      ensureDir();
      const target = filePath(sessionId);
      await withFileLock(target, () => {
        invalidateSession(sessionId);
        if (fs.existsSync(target)) fs.unlinkSync(target);
        if (fs.existsSync(target+".meta")) fs.unlinkSync(target+".meta");
      });
    },
  };
}
