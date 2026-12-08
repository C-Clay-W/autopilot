/** Node 分叉意图及独立快照；原子替换后才允许发布子会话元数据。 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ForkSnapshot, SessionForkStore } from "@autopilot-agent/core";
import { assertSafeNodePath } from "../chat-state";
import { safeFilePath, atomicReplace } from "../file-utils";
import { ensureNodeStateRoot, getNodeStatePaths } from "../state-root";
/** 为每个工作区状态根装配独立快照文件，并在读取时验证其内容指纹。 */
export function createNodeSessionForkStore(stateRoot: string): SessionForkStore {
    const directory = path.join(getNodeStatePaths(stateRoot).root, "forks");
    /** 防止状态目录被链接替换后越界读写。 */
    function target(id: string) { const file = safeFilePath(directory, id, ".json"); assertSafeNodePath(stateRoot, file); return file; }
    /** 源删除时只枚举该源尚在准备的意图，发布成功即清除标记。 */
    function pendingDirectory(sourceId:string){const dir=safeFilePath(path.join(directory,"pending"),sourceId,"");assertSafeNodePath(stateRoot,dir);return dir;}
    return {
        async pending(sourceId){const dir=pendingDirectory(sourceId);return fs.existsSync(dir)?fs.readdirSync(dir).filter(name=>/^[a-f0-9-]{36}$/.test(name)):[];},
        async releaseIntent(sourceId,id){const marker=safeFilePath(pendingDirectory(sourceId),id,"");assertSafeNodePath(stateRoot,marker);fs.rmSync(marker,{force:true});},
        async read(id) {
            const file = target(id);
            try {
                const { digest, snapshot } = JSON.parse(fs.readFileSync(file, "utf8"));
                if (!snapshot || digest !== createHash("sha256").update(JSON.stringify(snapshot)).digest("hex")) throw new Error("SESSION_FORK_CORRUPTED");
                return snapshot as ForkSnapshot;
            }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT")
                    return null;
                throw error;
            }
        },
        async write(id, snapshot) {
            ensureNodeStateRoot(stateRoot);
            const file = target(id);
            const marker=safeFilePath(pendingDirectory(snapshot.sourceSessionId),id,"");
            assertSafeNodePath(stateRoot,marker);
            atomicReplace(marker,"");
            const digest = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
            atomicReplace(file, JSON.stringify({digest,snapshot}));
        },
        async delete(id) { fs.rmSync(target(id), { force: true }); },
    };
}
