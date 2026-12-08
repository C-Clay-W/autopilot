/** 测试用的分叉快照库，读写均隔离引用。 */
import type { ForkSnapshot, SessionForkStore } from "../../ports/session-fork-store";
export class MemorySessionForkStore implements SessionForkStore {
    private snapshots = new Map<string, ForkSnapshot>();
    private intents=new Map<string,string>();
    async pending(sourceId:string){return [...this.intents].filter(function owned(entry){return entry[1]===sourceId;}).map(function child(entry){return entry[0];});}
    async releaseIntent(sourceId:string,id:string){if(this.intents.get(id)===sourceId)this.intents.delete(id);}
    async read(id: string) { return structuredClone(this.snapshots.get(id) ?? null); }
    async write(id: string, snapshot: ForkSnapshot) { this.intents.set(id,snapshot.sourceSessionId);this.snapshots.set(id, structuredClone(snapshot)); }
    async delete(id: string) { this.snapshots.delete(id); }
}
