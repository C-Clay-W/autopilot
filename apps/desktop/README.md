# Autopilot Desktop

Autopilot Desktop 0.5.0 是一个在本机项目目录中工作的桌面应用。你可以在 **Work** 里和 AP 对话并审阅它改过的文件，在 **Parallel** 里亲自操作多个终端，也可以在 **Orchestration** 里让 AP 主控拆分任务、委派执行者。

![Autopilot Desktop 0.5.0 浅色与深色主题对比](../../.github/Autopilot-0.5.0-desktop-themes.png)

## 安装与第一次对话

| 系统 | 安装方法 |
|---|---|
| Windows x64 | 打开 `AutopilotDesktopSetup-0.5.0-x64.exe`，在向导中选择目录并确认安装，再从开始菜单启动。 |
| macOS · Apple 芯片 | 打开 `AutopilotDesktop-0.5.0-arm64.dmg`，将应用拖入「应用程序」，再从那里启动。 |

两个安装包都携带 Node 20.20.2 和 Work 0.5.0。首次打开 Desktop 会离线加载 Work。要开始一次对话：

1. 打开「设置 → 模型配置」，保存主模型和服务商凭据。
2. 从欢迎页选择 **Work**，选择项目文件夹，核对路径后确认信任。
3. 点击「新建对话」，例如输入“概括项目结构，列出启动入口”。如果 AP 需要执行待审批操作，可以展开卡片核对命令和授权范围。
4. 想改用深色、浅色或跟随系统主题，可在设置中调整外观。

## Work · 从一条回复检查代码改动

- **带着材料提问。** 从右侧工作区文件树把文件添加到聊天，或把图片拖进输入框。也可以划选助手回复的一段文字，用 `Add to chat` 接着问。任务运行中，可选择引导当前轮或把消息排到下一轮。
- **逐个文件审阅。** 有实际改动的回复下方会出现 **Edited** 卡。打开「查看 Diff」可看这一轮改了哪些行。要看整个项目，进入右侧 **Changes**，用 **Uncommitted** 查看相对 HEAD 的工作区变化，用 **Unstaged** 查看尚未暂存的变化。
- **边读边验证。** 文件面板支持多个只读标签，可在 Markdown 排版和原文之间切换，从回复里的文件链接定位到行或章节。内置浏览器可打开网页、localhost 和本地 HTML，运行中的预览服务可从会话的「后台任务」查看或停止。
- **从旧回复另试一条路。** 在已完成回复旁点击「从此回复分叉」，新会话带入截至该回复的历史和图片。原会话仍可继续。同一台机器、同一用户下，也可在 Web Work 中打开已保存的项目会话。

## Parallel · 同时操作多个终端

选择双终端或四终端布局，再选项目目录。各窗格可运行 AP，也可使用本机已安装的 Claude Code、Codex、OpenCode 或 CodeBuddy。新装 CLI 后点「重新检测」。要从空白 Shell 开始，选择 **Freedom**。

可以向右或向下拆分窗格、拖动分隔线，或临时放大一个终端。终端多时，从智能体总台定位到需要输入或审批的窗格。

![Parallel 模式的并排终端，界面示例取自 0.4.0](../../.github/Autopilot-0.4.0-desktop-parallel.png)

## Orchestration · 把任务交给主控

选择项目并说明目标，例如“先梳理启动流程，再请另一位执行者复核”。主控可以直接处理，也可以拆分步骤并委派。打开底部步骤列表，点「定位终端」看某一步的执行过程。要补充总体要求，回主控终端输入；只涉及某一步时，可进入对应执行者终端。

任务结束后，可从任务历史接回原主控继续追问。「开始新任务」会另建任务记录。

![Orchestration 模式的主控与执行者，界面示例取自 0.4.0](../../.github/Autopilot-0.4.0-desktop-orchestration.png)

## 从源码运行

工程需要 Node.js 22.13+ 和 npm。内置 AP 终端另需独立 Node 20.20.2。先按[桌面用户手册的环境要求](../../agent/docs/Desktop-Reference.md#11-从源码启动的环境要求)准备本机运行时，再从仓库根目录执行：

```bash
npm ci
npm run prepare:browser -w apps/desktop
npm run desktop
```

根目录的 `desktop` 命令会先构建共享包和 CLI，再启动 Electron Forge。干净源码首次启用 Work，还需在共享包构建后退出 Desktop，运行 `npm run prepare:work-plugin -w apps/desktop`，重新启动并到「设置 → Work 插件」完成安装。发行包卸载或重新安装 Work 后也需完整重启，项目和会话历史会保留。

[桌面用户手册](../../agent/docs/Desktop-Reference.md) · [三端启动指南](../../agent/docs/HowToUse.md#desktop)
