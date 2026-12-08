/** Work 分叉冻结只读修改卡，后续展示不访问父会话或父工作树。 */
import type { RuntimePorts } from "@autopilot-agent/core";
import {freezeWorkHistory,type WorkForkSnapshot} from "../../../desktop/src/worker/work-fork-history";
export type WebForkWithEdits = WorkForkSnapshot;

/** 在当前 Core 分叉事务里为每个子消息绑定原轮补丁，已有继承链使用被冻结的副本。 */
export function withWebForkEdits(ports: RuntimePorts): RuntimePorts {
  const store = ports.sessionForkStore;
  if (!store) return ports;
  return { ...ports, sessionForkStore: {
    read: store.read.bind(store),
    pending: store.pending.bind(store),
    releaseIntent: store.releaseIntent.bind(store),
    delete: store.delete.bind(store),
    async write(id, snapshot: WebForkWithEdits, sourceRows) {
      if (sourceRows) {
        await freezeWorkHistory(ports,snapshot,sourceRows);
      }
      await store.write(id, snapshot);
    },
  } };
}
