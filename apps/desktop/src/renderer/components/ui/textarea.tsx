// 多行文本输入与 Desktop Input 使用相同的主题和焦点样式。
import type { ComponentProps } from "react";
import { cn } from "./utils";

/** 保留原生多行编辑与标签关联。 */
export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea className={cn("min-h-16 w-full rounded-md border border-input-border bg-bg px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent", className)} {...props} />;
}
