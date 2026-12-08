// 开发装配入口将唯一受限桥传入插件，不装配正式 Desktop 导航和运行宿主。
import { createRoot } from "react-dom/client";
import WorkSamplePlugin from "../../plugins/work-sample/entry";
import type { WorkSampleBridge } from "../shared/work/work-plugin-contract";
import "./styles.css";

declare global { interface Window { autopilotWorkSample: WorkSampleBridge } }

const host = window.autopilotWorkSample;
createRoot(document.getElementById("root")!).render(<WorkSamplePlugin host={host} />);
