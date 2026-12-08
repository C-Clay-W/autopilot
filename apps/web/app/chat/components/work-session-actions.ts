/** Work 消息和协作列表共享受信会话导航。 */
import { createContext } from "react";

export const WorkSessionActions = createContext<((href: string) => void) | null>(null);
