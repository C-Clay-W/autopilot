// Web 与 Desktop 共用的工具组和阶段摘要图标。
/** 根据工具组展开状态绘制 12px 文件夹图标，固定 viewBox 防止展开前后基线错位。 */
export function ToolGroupIcon({ expanded }: { expanded: boolean }) {
  if (expanded) return <svg className="h-3 w-3 shrink-0 text-accent" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><path d="M1.25 3h3l1.1 1.25h5.4v1.2H1.25z" /><path d="M1.25 5.45h9.5L9.7 10.25H1.25z" /></svg>;
  return <svg className="h-3 w-3 shrink-0 text-accent" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><path d="M1.25 2.25h3l1.1 1.5h5.4v6H1.25z" /><path d="M1.25 3.75h9.5" /></svg>;
}

/** 绘制无工具动作关联的阶段总结图标，避免将其误解为工具标签。 */
export function ThinkingIcon() {
  return <svg className="h-4 w-4 shrink-0 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="square" strokeLinejoin="miter" aria-hidden="true"><path d="M12 3.5a6 6 0 0 0-3.6 10.8c.8.6 1.1 1.4 1.1 2.2h5c0-.8.3-1.6 1.1-2.2A6 6 0 0 0 12 3.5Z" /><path d="M9.5 20.5h5M10 17.5h4" /></svg>;
}
