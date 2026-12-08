// 页面上下文先配置 Zod 全局无 JIT，再装载插件和外壳依赖；隔离 preload 的配置不能代替这里。
import { config } from "zod/v4/core";
config({ jitless: true });
