<p align="center">
  <img src=".github/Autopilot-logo.png" alt="Autopilot TUI logo" width="440">
</p>

<p align="center">
  <strong>Autopilot Agent</strong><br>
  一款零核心依赖、自研、经历持续真实开发使用、正在系统性打磨可靠性的个人 Agent 产品。<br>
  CLI、本地 Web 与 Desktop 共享 TypeScript Agent Runtime。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/autopilot-agent"><img src="https://img.shields.io/npm/v/autopilot-agent?style=flat-square" alt="npm version"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-runtime-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 运行时"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License: MIT"></a>
</p>

<p align="center">作者：ClayW</p>

## Autopilot：让 Agent 长期工作时保持正确

## 为什么做 Autopilot

**一个 Agent 编排不依赖第三方框架、Provider 中立、按五个包分层的本地 AI Coding Agent。** 主循环、上下文预算与压缩、工具调度、会话与审批由项目自行实现；CLI、Desktop Work 与本地 Web 共用同一套 Runtime。

- **掌握执行链路**：从模型采样、工具调用到结果回填与 checkpoint 恢复，关键状态与控制逻辑都可在源码中追溯。
- **模型协议与内核分离**：内核使用 Provider 中立消息，由协议 Adapter 处理 OpenAI Responses / Chat Completions 与 Anthropic Messages，避免把某一家模型的 wire 格式写进主循环。
- **同一内核，多种界面**：Core 管执行，Adapters 接宿主，Presentation 投影事件，三个宿主消费这些能力；无需为不同界面维护两套 Agent 编排。
- **把依赖用在合适的边界**：保留文件解析、向量存储、数据库驱动、参数校验、终端渲染和系统沙箱等成熟实现，把自研投入放在 Agent 的行为与控制链路上。

这里的“零框架依赖”指 **Agent 编排源码不调用第三方 Agent 框架**，不是零第三方包。具体证据与取舍见 [依赖审计：哪些自研，哪些交给成熟库](agent/docs/dependency-audit.md)。

## 架构一览

```mermaid
flowchart TB
  entry[autopilot-agent npm 入口] --> cli[CLI · Ink / text / JSONL]
  desktop[Desktop · Electron] --> terminals[Parallel / Orchestration]
  terminals --> cli
  desktop --> plugin[内置 Work 插件 · 会话界面]
  plugin -->|受限桥接| worker[Desktop Work Worker]
  web[本地 Web · Chat / Work] --> runtime[Core · Turn / 工具 / 审批]
  cli --> runtime
  worker --> runtime
  cli --> presentation[Presentation · 事件与时间线]
  web --> presentation
  worker --> presentation
  runtime --> models[OpenAI Responses / Chat Completions / Anthropic Messages]
  cli --> adapters[Adapters · Node 存储与宿主能力]
  web --> adapters
  worker --> adapters
  adapters -->|RuntimePorts| runtime
```

图中箭头表示安装、调用或能力装配关系。五个可发布包是入口包、CLI、Presentation、Core 和 Adapters；Web 是源码应用，Desktop 提供独立安装包。RAG 是 Core 可供宿主装配的能力，npm CLI 不提供私有知识库 RAG。

## 0.5.0 从哪里开始

| 想做的事 | 入口 |
|---|---|
| 在桌面项目中让 AP 工作，边看会话边审阅文件 | 安装 Desktop，在欢迎页选择 **Work**。Work 0.5.0 随安装包提供，首次启动自动离线加载。 |
| 在命令行执行任务或写脚本 | 安装 npm 入口包后，在项目目录运行 `ap`。使用 `/fork` 从一条已完成回复另开会话，`/attachments` 查看已上传图片。 |
| 并排操作多个终端，或由 AP 主控委派任务 | 在 Desktop 选择 Parallel 或 Orchestration。 |
| 在浏览器对话、阅读或审阅工作区 | 从源码启动 Web。Chat 处理临时附件，Work 在受信项目中读写文件，可查看同机 Desktop Work 的会话历史。 |

## 安装 CLI

安装需要 Node.js 和 npm。当前源码的 CLI 可使用 Node 26。以下示例固定使用 0.5.0。

```bash
npm install -g autopilot-agent@0.5.0
ap --help
```

主包自动带入 Core、Adapters、Presentation 和 CLI。ap 与 autopilot 等价。完整安装、模型配置、使用和排错见 [主包使用手册](packages/autopilot-agent/README.md)。npm CLI 不包含 Web 应用。

## 从源码运行

完整工程可使用 Node 26 安装依赖、运行 CLI 和 Web。Desktop 工程要求 Node 22.13+，安装包为内置 CLI 携带独立的 Node 20.20.2。各端操作见[三端启动指南](agent/docs/HowToUse.md)。

```bash
git clone https://github.com/C-Clay-W/autopilot.git
cd autopilot
npm ci
npm run build -w packages/core
npm run build -w packages/adapters
npm run build -w packages/presentation
npm run build -w apps/cli
# 用当前终端的 Node 运行 CLI
node apps/cli/dist/main.js --help
```

共享包构建后，Web 使用 `npm run dev -w apps/web -- --hostname 127.0.0.1`。用户配置、工作区和日常开发见 [源码使用指南](agent/docs/HowToUse.md)；构建与测试见 [BUILD.md](agent/docs/BUILD.md)。

## 项目组成

| 包 / 目录 | 职责 |
|---|---|
| [autopilot-agent](packages/autopilot-agent/README.md) | 用户安装入口，关联安装其余四包 |
| [@autopilot-agent/cli](apps/cli/README.md) | 命令解析、Controller、Ink TUI 与文本/JSONL 输出 |
| [@autopilot-agent/core](packages/core/README.md) | Runtime、审批、会话、工具、RAG 与宿主接口 |
| [@autopilot-agent/adapters](packages/adapters/README.md) | Node 存储、工作区、配置、沙箱及外部能力 |
| [@autopilot-agent/presentation](packages/presentation/README.md) | 共享安全事件投影、时间线、分组和展示文案 |
| [apps/desktop](apps/desktop/README.md) | Electron 桌面工作台，支持 Work 对话、并排终端和主控编排 |
| [apps/web](apps/web/README.md) | Next.js 本地 Chat / Work 界面，源码运行，不作为 npm 应用分发 |

源码与五个 npm 包当前版本均为 **0.5.0**；Web 仍仅通过源码运行。详见 [更新日志](CHANGELOG.md)。

CLI 支持单窗口多会话与主子 Thread 会话，可分派任务、沟通消息、汇报进展并集中处理审批。Web 支持 Thread 协议，创建平行会话并发处理任务，保持主控上下文；Chat 支持 Intelligent UI，动态展示图表、表格、选项、时间线和步骤。

## 文档

- 更新日志见 [CHANGELOG.md](CHANGELOG.md)。
- [依赖审计与自研边界](agent/docs/dependency-audit.md)
- [Desktop 使用手册](agent/docs/Desktop-Reference.md)
- [CLI 命令参考](agent/docs/CLI-Reference.md)
- [Core API 参考](agent/docs/Core-API.md)
- [源码启动与使用](agent/docs/HowToUse.md)

必要测试、配置及合成 fixture 随源码提供。真实 env、凭据、会话/数据库和内部运行记录不公开。

## Desktop主题切换

![Desktop主题切换](.github/Autopilot-0.5.0-desktop-themes.png)

## 0.4.0 Desktop 示例截图

<p align="center">
  <img src=".github/Autopilot-0.4.0-desktop-mode-selection.png" alt="Desktop 模式选择" width="960"><br>
  <em>Desktop 模式选择</em>
</p>

<p align="center">
  <img src=".github/Autopilot-0.4.0-desktop-orchestration.png" alt="Orchestration" width="960"><br>
  <em>Orchestration</em>
</p>

<p align="center">
  <img src=".github/Autopilot-0.4.0-desktop-parallel.png" alt="Parallel" width="960"><br>
  <em>Parallel</em>
</p>

## 0.3.0 示例截图

<p align="center">
  <img src=".github/Autopilot-0.3.0-cli-collaboration.png" alt="Autopilot 0.3.0 CLI 主子会话协作" width="960"><br>
  <em>CLI 主子会话协作</em>
</p>

<p align="center">
  <img src=".github/Autopilot-0.3.0-chat-charts.png" alt="Intelligent UI" width="960"><br>
  <em>Intelligent UI</em>
</p>

<p align="center">
  <img src=".github/Autopilot-0.3.0-web-approval.png" alt="Autopilot 0.3.0 Web Work 子会话审批提示" width="960"><br>
  <em>Web Work 子会话审批提示</em>
</p>

<p align="center">
  <img src=".github/Autopilot-0.3.0-web-progress.png" alt="Autopilot 0.3.0 Web Work 协作进展" width="960"><br>
  <em>Web Work 协作进展</em>
</p>

## 界面截图

<p align="center">
  <img src=".github/Autopilot-web2.png" alt="Autopilot Web 对话与任务界面" width="960"><br>
  <em>Autopilot Web 对话与任务操作</em>
</p>

<p align="center">
  <img src=".github/Autopilot-web.png" alt="Autopilot Web 工作界面" width="960"><br>
  <em>Autopilot Web 工作区</em>
</p>

<p align="center">
  <img src=".github/Autopilot-orca.png" alt="Autopilot CLI TUI 界面" width="960"><br>
  <em>Autopilot CLI TUI</em>
</p>

## 已知限制与平台边界

Autopilot 仍有已知限制，实际能力受操作系统、运行环境和工具链影响：

- Windows 不启用 OS 进程沙箱：`run_command`、后台 Job 等进程工具逐次审批后以当前用户权限直接执行，审批只代表你接受该执行方式，不代表已隔离。macOS 继续使用 Seatbelt 沙箱，沙箱不可用时受隔离保护的命令照旧拒绝执行。
- 后台 Job 的停止依赖平台进程树与运行时支持。遇到进程脱离跟踪、平台接口不支持或环境权限不足时，停止结果可能失败，进程树也未必能被精确、完整地终止；不要仅凭根进程退出判断整棵进程树已停止。
- Windows 宿主执行与后台 Job 的进程树生命周期仍有未闭合的真实环境验收；macOS 沙箱实机验证目前暂缓。因此，自动化测试或单一环境的成功不能代表所有系统均已验证。
- Windows 下 `npm`/`npx`/`pnpm` 经受信 `node.exe` + CLI 脚本解析启动，不执行 `.cmd` shim，也不经 shell 拼接；受信 CLI 缺失时命令拒绝执行。

当前版本不提供 `/plan` 和 `/goal` 模式。`/plan` 属于较早期 Agent 工作流设计：先规划、再执行，用来降低当时模型能力有限时的执行风险。现阶段可直接使用默认 Edit/Agent 模式，并明确要求“只分析和规划，不修改任何文件”，获得同等的规划效果。`/goal` 模式当前也未实现。

## 安全与贡献

Trust、工具审批和 OS 沙箱各有职责，full_access 仍受路径、Schema 和破坏性命令门禁约束。保留重要项目备份，审查模型改动，不把本地 Web 直接暴露到公网。

欢迎 Issue 和 PR，描述复现、环境及相关验证，避免提交密钥和原始会话。公开分支由开发主线筛选同步，贡献经审查纳入开发主线后再同步。当前为早期版本，平台和沙箱限制见主包手册。

## 许可证

项目代码使用 [MIT](LICENSE)，第三方材料保留独立授权，见 [THIRD_PARTY_NOTICES.md](agent/docs/THIRD_PARTY_NOTICES.md)。
