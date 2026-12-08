/** Work 界面共用 Edited 与 /undo 的单一确认流程。 */
import { useRef, useState } from "react";

interface UndoPreview { turnId: string; token: string; files: string[] }
interface UndoResponse extends Partial<UndoPreview> { status?: string; message?: string; error?: string }

/** 每个请求带发起时的会话 URL，过期响应不会开到另一会话。 */
export function useWorkUndo(url: string | undefined, canWrite: boolean, onApplied: () => Promise<unknown>) {
  const [stored, setPreview] = useState<{ url: string; preview: UndoPreview }>();
  const [feedback, setFeedback] = useState<{ url: string; text: string }>();
  const [working, setWorking] = useState(false);
  const busy = useRef(false);
  const current = useRef(url);
  current.current = url;
  const preview = stored?.url === url ? stored?.preview : undefined;

  /** 受信服务的领域状态与站点 HTTP 错误均转成安全回执。 */
  async function request(target: string, operation: "preview" | "confirm" | "cancel", turnId?: string, token?: string): Promise<UndoResponse> {
    const response = await fetch(target, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operation, turnId, token }) });
    return response.json();
  }

  /** 卡片和命令的预览只读，同会话只开一个确认。 */
  async function open(turnId?: string) {
    if (!url || !canWrite || busy.current) return;
    busy.current = true;
    setWorking(true);
    setPreview(undefined);
    setFeedback(undefined);
    try {
      const result = await request(url, "preview", turnId);
      if (current.current !== url) return;
      if (result.status === "available" && result.turnId && result.token && result.files?.length) {
        setPreview({ url, preview: { turnId: result.turnId, token: result.token, files: result.files } });
      } else setFeedback({ url, text: result.message || result.error || "无法预览撤销，请重试。" });
    } catch {
      if (current.current === url) setFeedback({ url, text: "无法预览撤销，请重试。" });
    } finally { busy.current = false; setWorking(false); }
  }

  /** 消耗页面确认，实际执行仍由服务端验证预览身份与文件快照。 */
  async function confirm() {
    if (!url || !canWrite || busy.current) return;
    if (!preview) { setFeedback({ url, text: "请先使用 /undo 或 Edited 卡预览文件。" }); return; }
    busy.current = true;
    setWorking(true);
    setPreview(undefined);
    try {
      const result = await request(url, "confirm", preview.turnId, preview.token);
      if (current.current !== url) return;
      setFeedback({ url, text: result.message || result.error || "撤销未确认，请刷新核对文件。" });
      if (result.status === "completed" || result.status === "failed") await onApplied();
    } catch {
      if (current.current === url) setFeedback({ url, text: "撤销未确认，请刷新核对文件。" });
    } finally { busy.current = false; setWorking(false); }
  }

  /** 关闭确认时立即放弃页面凭据，同时注销服务端凭据。 */
  function cancel() {
    setPreview(undefined);
    if (url && preview) void request(url, "cancel", preview.turnId, preview.token).catch(function unavailable() {});
  }
  return { preview, feedback: feedback?.url === url ? feedback?.text : undefined, working, open, confirm, cancel };
}
