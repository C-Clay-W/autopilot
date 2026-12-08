// 候选开发别名只暴露编译产物挂载函数，真实路径由启动命令校验后传给 Webpack。
declare module "work-plugin-candidate" {
  export function mount(element: HTMLElement, host: import("../shared/work/work-plugin-contract").WorkSampleBridge): () => void;
}
declare module "work-plugin-candidate-css";
