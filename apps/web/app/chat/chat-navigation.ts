/** chat-navigation.ts — Chat 查询参数导航工具。
 *
 * Chat 页面只改变 workspaceId/sessionId 查询参数；使用原生 History API
 * 让 Next Router 同步 URL 状态但不为每次切换启动新的 RSC 导航请求。
 *
 * 桌面 exe 或 macOS App 适配注意：宿主环境可能没有浏览器 `window`，
 * 也就没有 History API；届时应由宿主提供导航适配层。本轮 Web 版本暂不处理。
 */

import {conversationUrl,sessionApiUrl} from "./conversation-target";

const workId = /^[A-Za-z0-9_-]{1,128}$/;

/** 识别 Work 当前及旧版链接，绝对地址必须属于当前 Web 实例。 */
export function readWorkSessionLink(href: string, origin?: string): { workspaceId: string; sessionId: string } | null {
  if (!/^(?:\/?chat\/?\?|https?:\/\/)/i.test(href) || href.includes("\\")) return null;
  try {
    const url = new URL(href, origin ?? "http://work.invalid");
    if ((url.pathname !== "/chat" && url.pathname !== "/chat/") || url.username || url.password) return null;
    if (/^https?:/i.test(href) && url.origin !== origin) return null;
    const mode = url.searchParams.get("mode");
    if (mode !== "work" && (mode !== null || !url.searchParams.has("workspaceId"))) return null;
    const workspaceId = url.searchParams.get("workspaceId") ?? "";
    const sessionId = url.searchParams.get("sessionId") ?? "";
    const unique = ["mode", "workspaceId", "sessionId"].every(function once(key) { return url.searchParams.getAll(key).length <= 1; });
    return { workspaceId, sessionId: unique && workId.test(workspaceId) && workId.test(sessionId) ? sessionId : "" };
  } catch {
    return null;
  }
}

/** 侧栏与正文均以同一个保活会话导航提交已验证的目标。 */
export function selectConversation(workspaceId: string, sessionId: string): void {
  navigateChat(conversationUrl(workspaceId, sessionId));
}

/** 正文和收尾列表跳转前，以受信项目的单会话入口验证目标。 */
export async function verifyWorkSessionLink(href: string, origin: string, signal: AbortSignal) {
  const target = readWorkSessionLink(href, origin);
  if (!target?.sessionId) return null;
  const response = await fetch(sessionApiUrl(target.workspaceId, target.sessionId)!, { method: "HEAD", cache: "no-store", signal });
  return response.ok ? target : null;
}

/** 在当前 Chat 页面内更新查询参数，避免被运行中的 SSE 长请求阻塞。 */
export function navigateChat(url: string, replace = false): void {
  if (replace) {
    window.history.replaceState(null, "", url);
    return;
  }
  window.history.pushState(null, "", url);
}

/** 在指定项目创建真实会话；只有仍属发起页面的回执才能切换并聚焦。 */
export async function createAndOpenWork(workspaceId:string,current:()=>boolean){
  const response=await fetch(sessionApiUrl(workspaceId)!,{method:"POST"});
  if(!response.ok)throw new Error("新建会话失败");
  const session=await response.json();
  if(!current())return false;
  sessionStorage.setItem("focus-fork",session.id);
  navigateChat(conversationUrl(workspaceId,session.id));
  return true;
}
