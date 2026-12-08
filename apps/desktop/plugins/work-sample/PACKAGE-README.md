# Desktop Work S4 本地候选

包名 `@autopilot-agent/desktop-work-plugin`，候选版本 `0.1.0-s4.0`，Host API **精确版本 1**。这是固定事件回放页面，不访问真实会话或模型。`private: true` 阻止误发布。

兼容性仅声明 S3 开发样例宿主；`desktopCompatibility.appVersions: []` 表示没有已声明支持此包安装的正式 Desktop 版本，**不表示 Desktop 0.4.0 已有安装器**。S5 安装、重启与正式导航另行实现。

`manifest.json` 的 `rendererEntry` 指向编译后的 `dist/plugin.mjs`，`styleEntry` 指向 `dist/styles.css`。页面自带 React、ReactDOM、公开 Presentation selector、Desktop Button/Card 与必要 Tailwind 样式；无运行时 npm 依赖、Next、Node、宿主 IPC 实现、Worker、字体资源或用户数据。字体使用系统无衬线栈，深浅主题采用 Desktop token。宿主拥有桥与回放 Worker；包不授予任何额外能力。

开发宿主加载 CSS 后调用 `mount(element, host)`，传入 S3 `getContext/request/subscribe` 受限桥，返回卸载函数。API 1 目前仅覆盖 replay/snapshot/cancel/observe。本包不是通用第三方插件格式或不可信代码沙箱。

归档固定为 README、第三方许可证、manifest、package.json、files.json、编译后的 JS/CSS 共七个文件。`files.json` 记录其余六个文件的字节数和 SHA-256（不自哈希）；归档完整性由包外 `candidate.json` 的 SHA-256 与 npm SHA-512 integrity 记录。

本地复现与开发命令见仓库 `apps/desktop/plugins/work-sample/README.md` 的 S4 节；从仓库根执行 `npm run pack:work-plugin --workspace=@autopilot-agent/desktop` 直接生成并解包候选，不依赖 Web 构建或服务。
