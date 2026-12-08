/** 从当前回复创建独立 Work 会话；重试保留请求身份，离开后忽略迟到回执。 */
"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useSessionTaskContext } from "../session-task-context";
import { conversationUrl, sessionApiUrl } from "../conversation-target";
export default function ForkReply({ workspaceId, sessionId, turnId }: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
}) {
    const router=useRouter();
    const {refreshSessions}=useSessionTaskContext();
    const intent = useRef(""), pending = useRef(false), alive = useRef(true);
    const [message, setMessage] = useState("");
    useEffect(function track() { alive.current = true; return function leave() { alive.current = false; }; }, []);
    /** 在明确成功前复用意图，收到匹配回执后结束本次操作。 */
    async function create() {
        if (pending.current)
            return;
        pending.current = true;
        intent.current ||= crypto.randomUUID();
        const location = window.location.href;
        setMessage("正在分叉");
        try {
            const response = await fetch(sessionApiUrl(workspaceId, sessionId, "/fork")!, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ atTurnId: turnId, requestId: intent.current }) });
            if (!response.ok) throw new Error(response.status===404?"回复已不存在":response.status===409?"回复尚不可还原，请刷新会话后重试":"分叉失败，可重试");
            const receipt = await response.json();
            if (receipt.sourceSessionId !== sessionId || receipt.atTurnId !== turnId || !receipt.sessionId) throw new Error();
            intent.current = "";
            if (alive.current) setMessage("");
            void refreshSessions(workspaceId);
            if (alive.current && window.location.href === location && receipt.sourceSessionId === sessionId && receipt.atTurnId === turnId) {
                sessionStorage.setItem("focus-fork", receipt.sessionId);
                router.push(conversationUrl(workspaceId, receipt.sessionId));
            }
        }
        catch (error) {
            if (alive.current)
                setMessage(error instanceof Error && ["回复已不存在","回复尚不可还原，请刷新会话后重试"].includes(error.message)?error.message:"分叉失败，可重试");
        }
        finally {
            pending.current = false;
        }
    }
    return <><span className="relative inline-flex">
        <button type="button" onClick={create} aria-label="从此回复分叉" className="peer flex h-6 w-6 items-center justify-center border-2 border-ink bg-card text-ink hover:bg-ink hover:text-ink-on-dark focus-visible:bg-ink focus-visible:text-ink-on-dark">
            <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" strokeWidth={1} aria-hidden="true"><path d="M1.01503 8.0001L5.6964 8.0001C6.41913 8.0001 6.78049 8.0001 7.12115 7.91951C7.4232 7.84804 7.71233 7.73014 7.97821 7.57C8.27809 7.38939 8.5364 7.13669 9.05303 6.63129L11.3281 4.40564" stroke="currentColor" />
    <path d="M1.01221 7.9999L5.6964 7.9999C6.41913 7.9999 6.78049 7.9999 7.12115 8.08049C7.4232 8.15196 7.71233 8.26986 7.97821 8.43C8.27809 8.61061 8.5364 8.86331 9.05303 9.36871L11.3281 11.5944" stroke="currentColor" />
    <circle cx="12.4502" cy="3.3079" r="1.56962" stroke="currentColor" />
    <circle cx="12.4502" cy="12.6921" r="1.56962" stroke="currentColor" />
  </svg>
        </button>
        <span aria-hidden="true" className="pointer-events-none absolute bottom-full left-1/2 mb-1 hidden -translate-x-1/2 whitespace-nowrap bg-ink px-2 py-1 text-xs text-ink-on-dark peer-hover:block peer-focus-visible:block">从此回复分叉</span>
    </span><span role="status" className="text-xs">{message}</span></>;
}
