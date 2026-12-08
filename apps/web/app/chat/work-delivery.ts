/** Web Work 默认投递保存在当前浏览器配置中，所有会话共享同一订阅。 */
import { useSyncExternalStore } from "react";
type Delivery = "steer" | "queue";
const key = "autopilot.work.delivery";

/** 服务端首次展示使用与 Desktop 相同的引导默认值。 */
function initial(): Delivery { return "steer"; }
/** 只接受已知偏好。 */
function read(): Delivery { return typeof localStorage!=="undefined" && localStorage.getItem(key) === "queue" ? "queue" : "steer"; }
/** 同页设置往返和跨标签页都通知已挂载的输入框。 */
function subscribe(listener: () => void) {
  window.addEventListener("storage",listener);
  window.addEventListener(key,listener);
  return function leave(){window.removeEventListener("storage",listener); window.removeEventListener(key,listener);};
}
/** 立即发布已保存的默认方式。 */
export function saveWorkDelivery(value: Delivery) { localStorage.setItem(key,value); window.dispatchEvent(new Event(key)); }
/** 获取当前默认值。 */
export function useWorkDelivery(){ return useSyncExternalStore(subscribe,read,initial); }
