/** 根据相邻回合冻结的模型生成分割线文案，缺失事实时跳过。 */
import type { RuntimePorts } from "@autopilot-agent/core";

/** 只读取指定会话的 Turn 记录，不依赖可变菜单选择。 */
export async function workModelChanges(ports:RuntimePorts,sessionId:string) {
  const turns=(await ports.turnStore.list(sessionId)).slice().sort(function chronological(a,b){return a.startedAt-b.startedAt;});
  const labels=new Map<string,string>();
  for(const [index,turn] of turns.entries()){
    const before=turns[index-1]?.frozenRunConfig?.modelRef, after=turn.frozenRunConfig?.modelRef;
    if(!before || !after || before.provider===after.provider && before.modelId===after.modelId)continue;
    const qualify=before.provider!==after.provider;
    labels.set(turn.id,"模型从 "+(qualify?before.provider+"/":"")+before.modelId+" 更换到 "+(qualify?after.provider+"/":"")+after.modelId);
  }
  return labels;
}
