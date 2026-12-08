// 只为模型采样器重建标准 Response，按消费速度向 Main 请求流片段。
import { randomUUID } from "node:crypto";
import type { WorkProviderReply, WorkProviderRequest } from "../shared/work/work-provider-transport";

const waiting = new Map<string, { resolve(reply: WorkProviderReply): void; reject(error: unknown): void }>();

/** 私有回执每次只结算对应请求的一次 open 或 pull。 */
function receive(reply: WorkProviderReply) {
  if (!reply?.providerResult) return;
  const pending = waiting.get(reply.providerId);
  if (!pending) return;
  waiting.delete(reply.providerId);
  if (reply.providerResult === "error") pending.reject(new TypeError("fetch failed"));
  else pending.resolve(reply);
}

/** 父进程掉线时立即解开在途 fetch 和流读取。 */
function disconnect() {
  for (const pending of waiting.values()) pending.reject(new TypeError("fetch failed"));
  waiting.clear();
}

/** 把单次操作送入私有管道。取消无回执，发送失败由调用方决定如何收尾。 */
function send(message: WorkProviderRequest, failed: () => void) {
  if (!process.connected || !process.send) { failed(); return; }
  try {
    process.send(message, function sent(error) { if (error) failed(); });
  } catch { failed(); }
}

process.on("message", receive);
process.once("disconnect", disconnect);

/** 保留 fetch 的响应头、取消和流语义，供三种 Provider 协议复用。 */
export const workProviderFetch: typeof fetch = async function workProviderFetch(input, init) {
  const request = new Request(input, init);
  if (request.method !== "POST" || !/^https?:$/.test(new URL(request.url).protocol)) throw new TypeError("fetch failed");
  const { signal } = request;
  signal.throwIfAborted();
  const body = typeof init?.body === "string" ? init.body : await request.text();
  const providerId = randomUUID();
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;

  /** 停止读流后移除对原信号的监听。 */
  function finish() {
    waiting.delete(providerId);
    signal.removeEventListener("abort", abort);
  }

  /** 用户取消同时结算 Worker 的等待，并关闭 Main 的真实网络请求。 */
  function abort() {
    waiting.get(providerId)?.reject(signal.reason);
    stream?.error(signal.reason);
    finish();
    send({ providerId, providerOp: "cancel" }, function ignore() {});
  }

  /** 每条流同一时刻最多发出一次读取，保留浏览器流的背压。 */
  function exchange(message: WorkProviderRequest) {
    signal.throwIfAborted();
    return new Promise<WorkProviderReply>(function wait(resolve, reject) {
      const pending = { resolve, reject };
      waiting.set(providerId, pending);
      send(message, function failed() {
        if (waiting.get(providerId) !== pending) return;
        waiting.delete(providerId);
        reject(new TypeError("fetch failed"));
      });
    });
  }

  signal.addEventListener("abort", abort, { once: true });
  try {
    const reply = await exchange({ providerId, providerOp: "open", url: request.url, headers: Array.from(request.headers.entries()), body, redirect: request.redirect });
    signal.throwIfAborted();
    if (reply.providerResult !== "headers") throw new TypeError("fetch failed");
    if (!reply.stream) finish();
    const responseBody = reply.stream ? new ReadableStream<Uint8Array>({
      start(controller) { stream = controller; },
      async pull(controller) {
        try {
          const chunk = await exchange({ providerId, providerOp: "pull" });
          if (chunk.providerResult === "chunk") controller.enqueue(Buffer.from(chunk.data, "base64"));
          else if (chunk.providerResult === "done") { finish(); controller.close(); }
          else throw new TypeError("fetch failed");
        } catch (error) {
          finish();
          send({ providerId, providerOp: "cancel" }, function ignore() {});
          controller.error(error);
        }
      },
      cancel() {
        waiting.get(providerId)?.reject(new DOMException("aborted", "AbortError"));
        finish();
        send({ providerId, providerOp: "cancel" }, function ignore() {});
      },
    }, { highWaterMark: 0 }) : null;
    return new Response(responseBody, { status: reply.status, statusText: reply.statusText, headers: reply.headers });
  } catch (error) {
    finish();
    send({ providerId, providerOp: "cancel" }, function ignore() {});
    throw error;
  }
};
