// 独立候选自带 React 和页面控件；宿主只传入挂载节点与 API 1 受限桥。
import { createRoot } from "react-dom/client";
import WorkSamplePlugin from "./entry";
import type { WorkSampleBridge } from "../../src/shared/work/work-plugin-contract";

/** 页面与自身 React 一起挂载，避免依赖宿主 React 实例；卸载沿用组件退订逻辑。 */
export function mount(element: HTMLElement, host: WorkSampleBridge): () => void {
  const root = createRoot(element);
  root.render(<WorkSamplePlugin host={host} />);
  return function unmount() { root.unmount(); };
}
