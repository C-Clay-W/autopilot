// 开发期只读 Web 组件的类型声明；源码别名仅在样例启动命令中物化。
declare module "work-sample-web-baseline" {
  import type { ComponentType } from "react";
  import type { ToolCallItem } from "@autopilot-agent/presentation";
  const ToolCard: ComponentType<{ tool: ToolCallItem }>;
  export default ToolCard;
}
