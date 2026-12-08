/** Work 时间线分割线，供上下文压缩与实际模型切换共用。 */
import type { ReactNode } from "react";

/** 等宽横线垂直居中，窄列中的长标签可换行。 */
export default function WorkTimelineDivider({ children, className = "", pending }: { children: ReactNode; className?: string; pending?: boolean }) {
  return (
    <div role={pending ? "status" : undefined} className={`flex items-center gap-2 pt-2 text-center text-xs text-muted ${className}`}>
      <hr aria-hidden="true" className="min-w-3 flex-1 border-ink/30" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
      <hr aria-hidden="true" className="min-w-3 flex-1 border-ink/30" />
    </div>
  );
}
