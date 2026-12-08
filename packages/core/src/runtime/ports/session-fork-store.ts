/** 分叉私有存储。公开展示与可重建模型边界分别保存。 */
import type { AgentMessage } from "../../internal/types/agent-message";
import type { SessionPresentationMessage, SessionRunConfig } from "../domain";
import type { SessionImageRef } from "./session-image-store";
export interface ForkAnchor {
    turnId: string;
    historyEnd: number;
    prefix: number;
    suffix: AgentMessage[];
    defaults: SessionRunConfig;
}
export interface ForkSnapshot {
    version: 1;
    sourceSessionId: string;
    sourceTurnId: string;
    atTurnId: string;
    requestedTurnId?: string;
    title: string;
    history: SessionPresentationMessage[];
    anchors: ForkAnchor[];
    assets: SessionImageRef[];
}
export interface SessionForkStore {
    read(id: string): Promise<ForkSnapshot | null>;
    /** 宿主可按同序的来源消息绑定只读展示，来源行不另行落盘。 */
    write(id: string, snapshot: ForkSnapshot, sourceRows?: readonly SessionPresentationMessage[]): Promise<void>;
    pending(sourceId:string):Promise<string[]>;
    releaseIntent(sourceId:string,id:string):Promise<void>;
    delete(id: string): Promise<void>;
}
