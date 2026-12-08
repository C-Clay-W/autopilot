// 开发专用入口只挂载校验后的实际解包候选，不回退到插件源码或宿主页面控件。
import { mount } from "work-plugin-candidate";
import "work-plugin-candidate-css";
import type { WorkSampleBridge } from "../shared/work/work-plugin-contract";

declare global { interface Window { autopilotWorkSample: WorkSampleBridge } }

mount(document.getElementById("root")!, window.autopilotWorkSample);
