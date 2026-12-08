/** 渲染执行中的八点像素追逐环；动画在 reduced-motion 下由全局样式冻结。 */
export default function RunningRing() {
  return (
    <svg viewBox="0 0 16 16" className="session-status-ring h-4 w-4 text-accent" aria-hidden="true">
      <circle cx="8" cy="2" r="1.25" />
      <circle cx="12.25" cy="3.75" r="1.25" />
      <circle cx="14" cy="8" r="1.25" />
      <circle cx="12.25" cy="12.25" r="1.25" />
      <circle cx="8" cy="14" r="1.25" />
      <circle cx="3.75" cy="12.25" r="1.25" />
      <circle cx="2" cy="8" r="1.25" />
      <circle cx="3.75" cy="3.75" r="1.25" />
    </svg>
  );
}

