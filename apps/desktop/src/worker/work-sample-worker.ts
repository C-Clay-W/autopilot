// 普通 Work 的开发回放进程只推进固定序号，与编排 Worker、Runtime 和持久历史隔离。
import { replayEvents } from "../../plugins/work-sample/replay-fixture";

const generation = process.argv[2];
let timer: ReturnType<typeof setInterval> | undefined;
let sequence = 0;
let started = false;

/** 向唯一父宿主报告代次和进度，不传工具原始输入输出。 */
function send(kind: "tick" | "cancelled" | "ready", seq = sequence): void {
  process.parentPort.postMessage({ generation, kind, sequence: seq });
}

/** 明确停止才清除回放；页面退订没有进入此通道的命令。 */
function stop(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}

/** 私有通道只接受父宿主的固定控制帧，完成前按秒推进以便人工观察退订。 */
function control(message: Electron.MessageEvent): void {
  const value = message.data;
  if (!value || value.generation !== generation) return;
  if (value.kind === "shutdown") { stop(); process.exit(0); }
  if (value.kind === "cancel") { stop(); send("cancelled"); return; }
  if (value.kind !== "replay" || started) return;
  started = true;
  timer = setInterval(function tick() {
    send("tick", ++sequence);
    if (sequence === replayEvents.length) stop();
  }, 1000);
}

process.parentPort.on("message", control);
send("ready");
