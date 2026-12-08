// 普通 Desktop Work 的模型 HTTP 使用独立的 Chromium 系统代理会话。
import { session, type Session } from "electron";
import type { ChildProcess } from "node:child_process";
import type { WorkProviderReply, WorkProviderRequest } from "../../shared/work/work-provider-transport";

let providerNetwork: Promise<Session> | undefined;

/** 初始化内存会话，Chromium 按每次请求的 URL 应用系统代理和绕过规则。 */
async function openProviderNetwork() {
  const network = session.fromPartition("autopilot-work-provider", { cache: false });
  await network.setProxy({ mode: "system" });
  return network;
}

/** 所有 Work Worker 共用模型专用会话，初始化失败时允许后续请求重试。 */
export function getWorkProviderNetwork() {
  return providerNetwork ??= openProviderNetwork().catch(function failed(error: unknown) {
    providerNetwork = undefined;
    throw error;
  });
}

/** 只走 Chromium 的 HTTP(S) 网络，隔离浏览器 Cookie、自定义协议和缓存。 */
async function fetchProvider(url: string, init: RequestInit) {
  const network = await getWorkProviderNetwork();
  return network.fetch(url, { ...init, bypassCustomProtocolHandlers: true, credentials: "omit", cache: "no-store" });
}

/** 每个 Worker 的请求和响应流独立管理，管道关闭即取消其未完成请求。 */
export function attachWorkProviderTransport(child: ChildProcess, canOpen: () => boolean) {
  const streams = new Map<string, { controller: AbortController; reader?: ReadableStreamDefaultReader<Uint8Array>; reading?: boolean }>();

  /** 删除请求身份并终止实际连接，迟到片段不能重用该身份。 */
  function cancel(id: string) {
    const active = streams.get(id);
    if (!active) return;
    streams.delete(id);
    active.controller.abort();
    void active.reader?.cancel().catch(function ignore() {});
  }

  /** 断开与退出共用回收路径，禁止留下活跃连接。 */
  function close() {
    for (const id of streams.keys()) cancel(id);
  }

  /** 私有回执故障只取消对应连接，避免把网络异常或凭据写入日志。 */
  function send(reply: WorkProviderReply) {
    if (!child.connected) { cancel(reply.providerId); return; }
    try {
      child.send(reply, function sent(error) { if (error) cancel(reply.providerId); });
    } catch { cancel(reply.providerId); }
  }

  /** 只接纳已登记 Worker 的 HTTP(S) POST 请求，响应头到达即可交给现有协议 Adapter。 */
  async function open(m: Extract<WorkProviderRequest, { providerOp: "open" }>) {
    const id = m.providerId;
    if (!canOpen() || streams.has(id)) { send({ providerId: id, providerResult: "error" }); return; }
    const active = { controller: new AbortController(), reader: undefined as ReadableStreamDefaultReader<Uint8Array> | undefined };
    streams.set(id, active);
    try {
      const url = new URL(m.url);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || typeof m.body !== "string") throw new TypeError();
      const response = await fetchProvider(url.href, { method: "POST", headers: new Headers(m.headers), body: m.body, redirect: m.redirect, signal: active.controller.signal });
      if (streams.get(id) !== active) return;
      active.reader = response.body?.getReader();
      if (!active.reader) streams.delete(id);
      send({ providerId: id, providerResult: "headers", status: response.status, statusText: response.statusText, headers: Array.from(response.headers.entries()), stream: !!active.reader });
    } catch {
      if (streams.get(id) !== active) return;
      cancel(id);
      send({ providerId: id, providerResult: "error" });
    }
  }

  /** Worker 消费一片才读取下一片，避免在 IPC 上累积整个 SSE 响应。 */
  async function pull(id: string) {
    const active = streams.get(id);
    if (!active?.reader || active.reading) { send({ providerId: id, providerResult: "error" }); return; }
    active.reading = true;
    try {
      const { done, value } = await active.reader.read();
      if (streams.get(id) !== active) return;
      if (done) {
        streams.delete(id);
        active.reader.releaseLock();
        send({ providerId: id, providerResult: "done" });
      } else {
        send({ providerId: id, providerResult: "chunk", data: Buffer.from(value).toString("base64") });
      }
    } catch {
      if (streams.get(id) !== active) return;
      cancel(id);
      send({ providerId: id, providerResult: "error" });
    } finally { active.reading = false; }
  }

  /** 独立于会话操作队列处理流，以便执行中继续停止或补充输入。 */
  function receive(m: WorkProviderRequest) {
    if (!m || typeof m.providerId !== "string" || !/^[a-f0-9-]{36}$/.test(m.providerId)) return;
    if (m.providerOp === "open") void open(m);
    else if (m.providerOp === "pull") void pull(m.providerId);
    else if (m.providerOp === "cancel") cancel(m.providerId);
  }
  child.on("message", receive);
  child.once("disconnect", close);
  child.once("exit", close);
  child.once("error", close);
}
