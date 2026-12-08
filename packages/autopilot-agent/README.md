<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-logo.png" alt="Autopilot TUI logo" width="440">
</p>

<p align="center">
  <strong>Autopilot Agent</strong><br>
  本地 AI 编程助手：阅读与修改项目、执行开发命令、跟踪后台任务、管理会话。<br>
  CLI、Desktop 和本地 Web 共享 TypeScript Agent Runtime。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/autopilot-agent"><img src="https://img.shields.io/npm/v/autopilot-agent?style=flat-square" alt="npm version"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-runtime-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 运行时"></a>
  <a href="https://github.com/C-Clay-W/autopilot/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License: MIT"></a>
</p>

<p align="center">作者：ClayW</p>

## 0.5.0 从哪里开始

| 想做的事 | 入口 |
|---|---|
| 在桌面项目中让 AP 工作，边看会话边审阅文件 | 安装 Desktop，在欢迎页选择 **Work**。Work 0.5.0 随安装包提供，首次启动自动离线加载。 |
| 在命令行执行任务或写脚本 | 安装 npm 入口包后，在项目目录运行 `ap`。使用 `/fork` 从一条已完成回复另开会话，`/attachments` 查看已上传图片。 |
| 并排操作多个终端，或由 AP 主控委派任务 | 在 Desktop 选择 Parallel 或 Orchestration。 |
| 在浏览器对话、阅读或审阅工作区 | 从源码启动 Web。Chat 处理临时附件，Work 在受信项目中读写文件，可查看同机 Desktop Work 的会话历史。 |

## 为什么做 Autopilot

**一个 Agent 编排不依赖第三方框架、Provider 中立、按五个包分层的本地 AI 编程助手。** 主循环、上下文预算与压缩、工具调度、会话与审批由项目自行实现；CLI、Desktop Work 与本地 Web 共用同一套 Runtime。

- **掌握执行链路**：从模型采样、工具调用到结果回填与 checkpoint 恢复，关键状态与控制逻辑都可在源码中追溯。
- **模型协议与内核分离**：内核使用 Provider 中立消息，由协议 Adapter 处理 OpenAI Responses、Chat Completions 与 Anthropic Messages，避免把某一家模型的 wire 格式写进主循环。
- **同一内核，多种界面**：Core 管执行，Adapters 接宿主，Presentation 投影事件，三个宿主消费这些能力；无需为不同界面维护两套 Agent 编排。
- **把依赖用在合适的边界**：保留文件解析、向量存储、数据库驱动、参数校验、终端渲染和系统沙箱等成熟实现，把自研投入放在 Agent 的行为与控制链路上。

这里的“零框架依赖”指 **Agent 编排源码不调用第三方 Agent 框架**，不是零第三方包。具体证据与取舍见 [依赖审计：哪些自研，哪些交给成熟库](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/dependency-audit.md)。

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

## 安装 CLI

先安装 Node.js 和 npm。当前源码可使用 Node 26，入口包和 CLI 包均未设置 `engines.node`。通过 npm 安装指定版本时，版本检查以该版本发布时的包清单为准。

```bash
npm install -g autopilot-agent@0.5.0
ap --help
```

主包自动带入 Core、Adapters、Presentation 和 CLI。ap 与 autopilot 等价。完整安装、模型配置、使用和排错见 [主包使用手册](https://github.com/C-Clay-W/autopilot/blob/main/packages/autopilot-agent/README.md)。npm CLI 不包含 Web 应用。

## 配置 settings.json

CLI 不读取开发仓库的 Web `.env.local`，用户无需复制该文件。用户配置位于 Windows 的 `%USERPROFILE%\.autopilot\settings.json`，macOS 的 `~/.autopilot/settings.json`。目录不存在时自行创建；只创建一个 JSON 对象文件，不写注释、尾随逗号或 `schemaVersion`。显式 schemaVersion 会导致整份来源被忽略。

### 默认 Anthropic Messages 连接

替换以下占位密钥和模型 ID：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.anthropic.com",
    "ANTHROPIC_API_KEY": "YOUR_API_KEY"
  },
  "model": "YOUR_MODEL_ID"
}
```

认证也可以使用 `ANTHROPIC_AUTH_TOKEN`，但它与 `ANTHROPIC_API_KEY` 只能配置一个；同时配置会产生认证冲突。默认连接按 Anthropic Messages 协议发送请求，不能只改 URL 就接入任意 Chat Completions 服务。Base URL 不手工追加 `/v1/messages`，不得包含 URL 用户名/密码、query 或 fragment。

### 显式 Chat Completions 连接

需要使用经过验证的 OpenAI Chat Completions 兼容服务时，声明协议、模型目录和凭据引用：

```json
{
  "env": { "USER_SETTINGS_CUSTOM_API_KEY": "YOUR_API_KEY" },
  "providerRoutes": {
    "custom": {
      "id": "custom",
      "apiProtocol": "openai-chat-completions",
      "baseUrl": "https://api.example.com/v1",
      "credentialRef": { "provider": "custom", "key": "USER_SETTINGS_CUSTOM_API_KEY" },
      "models": [{ "id": "YOUR_MODEL_ID" }]
    }
  },
  "model": "custom/YOUR_MODEL_ID"
}
```

示例域名和模型必须替换。route 的 id 必须等于字典 key，credentialRef.provider 必须等于该 id，key 对应用户文件 env 中的凭据名，models 非空且 id 不重复；Base URL 不追加 `/chat/completions`。不要同时设置 `env.ANTHROPIC_MODEL`，它会优先选择默认主连接。

支持的协议为 `anthropic-messages`、`openai-chat-completions` 和 `openai-responses`。OpenAI Responses 的连接、模型和推理配置示例见 [CLI 参考](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/CLI-Reference.md)。

### 常用可选参数

| 字段 | settings.json 中的写法与限制 |
|---|---|
| `model` | 模型 ID 或已声明的 routeId/modelId；opus/sonnet/haiku alias 必须先通过 User env 的 ANTHROPIC_DEFAULT_OPUS_MODEL/SONNET_MODEL/HAIKU_MODEL 映射 |
| `env.ANTHROPIC_MODEL` | 可接受模型 ID/alias，但优先于顶层 model；推荐省略，避免覆盖后续 config set model |
| `availableModels` | User-only，非空且无重复的字符串数组；限制默认连接的主/子模型选择，不声明能力；route 模型仍使用其 models 清单 |
| `modelOverrides` | User-only，字符串映射对象；只允许单跳替换，禁止自映射、链和循环；结果仍需属于合法模型目录 |
| `effortLevel` | 顶层字符串 none/low/medium/high/xhigh/max；最终效果受模型与协议能力限制 |
| `env.CLAUDE_CODE_EFFORT_LEVEL` | 根据模型能力选择的推理强度，优先于顶层；auto/unset 清除显式 effort，不等于关闭思考 |
| `alwaysThinkingEnabled` | JSON 布尔值，不写成字符串；实际请求仍取决于模型能力 |
| `maxOutputTokens` | User-only，JSON 整数 1–1,000,000；输出预算，不是上下文大小 |
| `env.API_TIMEOUT_MS` | User-only，默认主连接超时的整数字符串，1,000–600,000 毫秒，例如 `"60000"` |
| `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW` | User-only，十进制整数字符串 1–10,000,000，声明 compact 窗口 |
| `visionModel` | User-only，false 关闭，或已声明 Chat Completions route 的 routeId/modelId；省略时继承主模型 |
| `webSearch` | User-only，false 关闭；完整对象需 provider/baseUrl/model/credentialRef 四字段，provider 为 deepseek/openai-compatible/xiaomi-mimo 且引用 provider 一致 |
| `sandbox` | mode 为 read-only/workspace-write；allowedDomains、deniedRead、deniedWrite 为无重复字符串数组，不能含裸星号；mode/allowedDomains 仅 User，deny 可由各层收窄 |

env 的值必须是字符串；模型和默认连接凭据不含首尾空白或控制字符，其他凭据也应避免空白。未知 env 项不会自动成为进程环境变量，显式 route 的凭据通过引用从原始用户文件读取。不要在 settings 中声明 danger-full-access。

工作区可另有 `.autopilot/settings.json` 和 `.autopilot/settings.local.json`，仅 Trust 后读取；通常按 User → Project → Local 覆盖允许字段。模型连接、凭据、providerRoutes、availableModels、modelOverrides 等来自 User，项目不能自行引入未授权模型或凭据。不要把密钥放进项目文件或版本控制。

`ap config set` 只允许 model、effortLevel、availableModels 三个 key，并需显式 `--scope`；文件中的 availableModels 是数组，命令参数则是逗号列表。config set 成功不代表所有 resolver 诊断都通过，Project/Local 的 availableModels 不生效。凭据和 endpoint 用手工编辑用户文件配置，config show 不回显它们。

当前 writer 会拒绝含 providerRoutes.credentialRef 或 maxOutputTokens 等字段的文件上的普通 config set；这类完整配置请直接编辑用户文件。config get/show 读取所选 scope 的脱敏文件值，不是多层合并后的最终有效配置。

```bash
ap config set model YOUR_MODEL_ID --scope user
ap config set effortLevel high --scope user
ap config set availableModels MODEL_A,MODEL_B --scope user
```

不要同时使用 env.ANTHROPIC_MODEL 和 config set model；声明 availableModels 后，当前默认主模型也必须在列表中。CLI 不因用户 settings 含有 RAG 配置而获得私有知识库工具。

## 开始使用

进入要处理的项目目录后运行：

```bash
ap
```

首次使用按提示确认工作区 Trust，再运行 `ap doctor` 核对 settings、model 和 credential；未 Trust 时这些检查会 SKIP。`ap doctor` 默认离线，只有显式 `ap doctor --connectivity` 才探测 Provider。`ap` 进入交互模式；也可以提交单次任务：

```bash
ap chat "分析当前项目结构，不修改文件"
```

常用管理命令：

```bash
ap session list
ap trust status
ap sandbox status
```

查看各命令的具体参数与限制：`ap --help`。更新和卸载：

```bash
npm install -g autopilot-agent@latest
npm uninstall -g autopilot-agent
```

卸载 npm 包不表示删除用户配置、凭据或会话数据。

## npm 0.5.0 的已知限制

- Windows 不启用 OS 进程沙箱；命令和后台 Job 按权限模式与风险审批后以当前用户权限执行，host MCP 另按授权执行，审批不提供隔离。`ap sandbox status` / `ap sandbox setup --yes` 返回停用报告，不安装 Windows 沙箱。
- 后台 Job 的完整进程树回收仍有真实环境验收边界；不要仅凭根进程退出判断整棵进程树已停止。macOS 继续使用 Seatbelt，沙箱不可用时受隔离保护的命令拒绝执行。
- macOS 全链路验收尚未完成，Linux 未纳入本次支持验收。Provider 可用性、限额和调用费用由所配置的服务决定。
- 当前为早期版本，重要工作区请保留版本控制或备份；不承诺任意平台、协议端点和外部工具的兼容性。

## 功能与工作流

- 阅读和搜索项目文件，解释结构、排查错误，使用 @文件提及补充上下文。
- 按需求编辑文件、执行开发命令，并把需要确认的操作交给审批。
- 用 Todo 跟踪任务，通过后台 Job 查看输出和请求停止。
- 保存会话、恢复可继续的任务，按模型能力管理上下文和压缩。
- 通过单窗口多会话与主子 Thread 会话分派任务、沟通消息和查看进展。`Ctrl+T` 切换会话，`Ctrl+A` 处理待审批、待回答或可安全重试的请求。
- 输入图片并关联历史图片，按模型和工具能力进行分析。已知旧版工作区在受信初始化时自动备份升级。
- 加载本机 Skills；配置并显式授权 MCP 服务后扩展工具。
- 按需配置网页搜索和视觉服务；这些服务与主问答连接的能力、费用和限制分别处理。

第一次可以输入“分析项目结构，先不要修改文件”，确认工作区、模型和权限设置符合预期，再进行实际修改。

## 交互命令速查

| 命令 | 用途 |
|---|---|
| /fork [turnId]、/attachments | 从已完成回复建立新会话、列出已上传图片 |
| /model、/effort | 模型与思考强度，受可用模型清单和服务能力限制 |
| /skill | 查看并选择 Skill |
| /permissions | 查看或调整后续任务的权限模式 |
| /context、/context all | 上下文用量和分项信息 |
| /compact | 压缩当前会话上下文 |
| /queue 需求 | 将下一条需求排队 |
| /jobs | 查看后台任务，按提示读取输出或停止 |
| /undo | 先查看最近一轮可撤销文件改动，再确认撤销 |
| /cancel、/exit | 取消任务或退出 |

完整命令语法见 [CLI 参考](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/CLI-Reference.md)。该参考随源码更新，按安装版的 `ap --help` 核对可用命令。

## 脚本调用与会话管理

```bash
ap chat "解释这个项目的启动流程" --output text
ap chat "列出关键模块" --output jsonl
ap session list
ap resume --session SESSION_ID
ap project list
ap trust status
ap mcp list
ap job list
```

将 SESSION_ID 替换为自己的会话 ID。交互模式有 TTY 时使用 Ink；text 输出纯文本；jsonl 输出逐事件 JSON，不输出 ANSI 或交互提示。非交互命令不能替你完成未授权操作的人工确认；检查实际终态和退出码，不只判断进程是否启动。

全局选项 --workspace-root、--state-root、--trust-root 可显式控制项目与状态位置。默认项目是启动时当前目录；更换目录前确认是否仍在预期工作区。

## Trust、权限、沙箱与 MCP

Trust 表示你允许该项目作为工作区参与运行，不等于自动批准全部操作。ask、auto_approve、full_access 是工具授权策略；auto_approve 的安全写入和工作区命令仍依赖 Trust，full_access 仍保留路径、Schema 和破坏性命令检查。

Windows 的进程执行不提供 OS 沙箱；macOS 的 Seatbelt 隔离依赖相应系统条件。使用 ap sandbox status / ap doctor 检查实际状态，不把 npm 安装成功或拒绝执行当成隔离验收。MCP server 的 command 需要显式授权；项目 Trust 不代替 MCP 审批，默认 host MCP 不提供 OS 隔离。

提交重要任务前保留 Git 提交或备份。Undo 只覆盖可撤销的文件修改，不是数据库、网络副作用、外部进程或任意命令的通用回滚。

## 配置和数据存放

用户配置位于 home 下 .autopilot；各工作区的持久状态按 canonical 工作区身份分离。配置、会话、checkpoint、日志及工具输出可能含项目内容，应按本地用户数据管理，不上传到公共 Issue。

--state-root / --trust-root 会改变状态或 Trust 的读取位置，调试时记录自己的参数，避免把新目录误认为会话丢失。npm uninstall 只卸载程序，不自动删除这些数据。不要为排查问题直接清空未知的状态目录。

## 常见问题

| 问题 | 处理方向 |
|---|---|
| npm 提示 `EBADENGINE` | 核对警告中的包名、版本及其 Node 范围，用当前终端的 `node --version` 检查实际版本 |
| Windows 拦截 npm.ps1 | 改用 npm.cmd，不必修改系统执行策略 |
| ap 找不到或仍是旧版本 | 检查 npm 全局 bin 与命令解析路径，例如 PowerShell 的 Get-Command ap |
| doctor 的配置检查 SKIP | 先在交互终端确认当前工作区 Trust |
| 401/403 或模型不可用 | 检查密钥、endpoint、协议、完整模型 ID 和服务商权限；不要把真实 Key 发到 Issue |
| Chat Completions 接不上 | 使用 providerRoutes 声明协议，baseUrl 不追加 /chat/completions |
| config set 拒绝已有文件 | 完整自定义连接配置可直接编辑用户 settings；不要为绕过校验删掉密钥引用 |
| 没有私有知识库工具 | npm CLI 当前不开放该能力；Core/Web 的 RAG 是另行装配的宿主能力 |
| 沙箱或后台任务停止异常 | 查看状态与已知限制，在一次性项目复现，勿盲目重试系统初始化 |

模型服务和网络连通性由你选择的 Provider 决定。协议兼容不代表所有模型的工具调用、流式 usage、reasoning 和上下文能力都一致。

## 五包组成与源码

```text
autopilot-agent@0.5.0
├── @autopilot-agent/cli@0.5.0
│   └── @autopilot-agent/presentation@0.5.0
├── @autopilot-agent/core@0.5.0
└── @autopilot-agent/adapters@0.5.0
```

CLI 也直接依赖 Core 和 Adapters，Adapters/Presentation 依赖 Core。主包的 bin 解析已安装的 CLI 并转发参数、标准流及退出结果；不重复实现 Agent Runtime。schema/cc-compatible-settings.schema.json 提供配置结构参考，实际允许字段仍受 Runtime 校验。

源码仓库：https://github.com/C-Clay-W/autopilot 。源码还包含 Web；它不随 npm 主包安装。开发者可阅读各包 README、Core API 和 BUILD.md，从源码修改并验证。源码与 npm 分别交付；Web 不随 CLI 包安装，实际能力仍取决于宿主与平台。

## 从源码运行

```bash
git clone https://github.com/C-Clay-W/autopilot.git
cd autopilot
npm ci
npm run build -w packages/core
npm run build -w packages/adapters
npm run build -w packages/presentation
npm run build -w apps/cli
node apps/cli/dist/main.js --help
```

共享包构建后，Web 使用 `npm run dev -w apps/web -- --hostname 127.0.0.1`。用户配置、工作区和日常开发见 [源码使用指南](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/HowToUse.md)；构建与测试见 [BUILD.md](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/BUILD.md)。

## 项目组成

| 包 / 目录 | 职责 |
|---|---|
| [autopilot-agent](https://github.com/C-Clay-W/autopilot/blob/main/packages/autopilot-agent/README.md) | 用户安装入口，关联安装其余四包 |
| [@autopilot-agent/cli](https://github.com/C-Clay-W/autopilot/blob/main/apps/cli/README.md) | 命令解析、Controller、Ink TUI 与文本/JSONL 输出 |
| [@autopilot-agent/core](https://github.com/C-Clay-W/autopilot/blob/main/packages/core/README.md) | Runtime、审批、会话、工具、RAG 与宿主接口 |
| [@autopilot-agent/adapters](https://github.com/C-Clay-W/autopilot/blob/main/packages/adapters/README.md) | Node 存储、工作区、配置、沙箱及外部能力 |
| [@autopilot-agent/presentation](https://github.com/C-Clay-W/autopilot/blob/main/packages/presentation/README.md) | 共享安全事件投影、时间线、分组和展示文案 |
| [Desktop](https://github.com/C-Clay-W/autopilot/blob/main/apps/desktop/README.md) | 桌面 Work、终端和编排 |
| [apps/web](https://github.com/C-Clay-W/autopilot/blob/main/apps/web/README.md) | Next.js 本地 Chat / Work 界面，源码运行，不作为 npm 应用分发 |

本次 npm 发布版本为 **0.5.0**，包含匹配版本的五个 CLI 包；Web 和 Desktop 均不随 npm CLI 安装。详见 [更新日志](https://github.com/C-Clay-W/autopilot/blob/main/CHANGELOG.md)。

## 0.4.0 更新

- 支持 OpenAI Responses、Chat Completions 和 Anthropic Messages。可在用户级 settings.json 选择连接和模型，使用 `/effort` 调整该模型支持的推理强度。
- CLI 支持用 Ctrl+G 重看保留的通知，并可翻页阅读长命令结果。普通 CLI 使用 `ap --help` 查看启动帮助。

## 0.3.0 更新

- CLI 支持单窗口多会话、主子会话任务分派、进展汇报和双入口审批。`Ctrl+T` 切换会话，`Ctrl+A` 处理待审批或待回答请求。
- 增加 CLI 图片输入、会话 Token 与耗时展示，以及大段命令输出回读。图片处理取决于所配模型及工具能力。
- 已知旧版工作区与会话在受信初始化时自动备份升级，改进历史任务继续执行、审批衔接和任务状态展示。
- 优化长会话、上下文缓存、文件读取和终端布局，减少重复读取、重复进展消息与无效审批提示。
- 源码 Web Chat 增加交互式图表、表格、选项、时间线和步骤展示；Web Work 保留内置预览面板。Web 通过源码运行。

模型与凭据继续通过用户级 settings.json 配置，CLI 默认使用启动目录作为工作区，可用 `--workspace-root` 指定。CLI 配置示例与命令说明见 [CLI 参考](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/CLI-Reference.md)。

## 新会话设置

Web Work、Desktop Work 与 CLI 共用当前系统用户的 `~/.autopilot/settings.json`。首次启动和新建会话不会补写以下字段。在任一端确认模型、思考强度或权限后，只写入对应的顶层字段。三端下次新建普通会话时立即读取，缺少哪项就沿用该项原有默认规则。已打开的其他会话及运行中的回合保留原配置。开启完全访问时仍需按宿主提示确认。

以下示例假设已配置可用的 `firstParty` 模型，可将需要的字段合并进现有配置。

```json
{
  "sessionModel": { "provider": "firstParty", "modelId": "provider-model-id" },
  "sessionReasoningEffort": "medium",
  "sessionPermissionMode": "ask"
}
```

## 文档

- 更新日志见 [CHANGELOG.md](https://github.com/C-Clay-W/autopilot/blob/main/CHANGELOG.md)。
- [依赖审计与自研边界](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/dependency-audit.md)
- [Desktop 使用手册](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/Desktop-Reference.md)
- [CLI 命令参考](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/CLI-Reference.md)
- [Core API 参考](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/Core-API.md)
- [源码启动与使用](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/HowToUse.md)

必要测试、配置及合成 fixture 随源码提供。真实 env、凭据、会话/数据库和内部运行记录不公开。

## Desktop主题切换

![Desktop主题切换](https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-0.5.0-desktop-themes.png)

## 0.4.0 Desktop 示例截图

<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-0.4.0-desktop-mode-selection.png" alt="Desktop 模式选择" width="960"><br>
  <em>Desktop 模式选择</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-0.4.0-desktop-orchestration.png" alt="Orchestration" width="960"><br>
  <em>Orchestration</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-0.4.0-desktop-parallel.png" alt="Parallel" width="960"><br>
  <em>Parallel</em>
</p>

## 0.3.0 示例截图

<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-0.3.0-cli-collaboration.png" alt="Autopilot 0.3.0 CLI 主子会话协作" width="960"><br>
  <em>CLI 主子会话协作</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-0.3.0-chat-charts.png" alt="Intelligent UI" width="960"><br>
  <em>Intelligent UI</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-0.3.0-web-approval.png" alt="Autopilot 0.3.0 Web Work 子会话审批提示" width="960"><br>
  <em>Web Work 子会话审批提示</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-0.3.0-web-progress.png" alt="Autopilot 0.3.0 Web Work 协作进展" width="960"><br>
  <em>Web Work 协作进展</em>
</p>

## 界面截图

<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-web2.png" alt="Autopilot Web 对话与任务界面" width="960"><br>
  <em>Autopilot Web 对话与任务操作</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-web.png" alt="Autopilot Web 工作界面" width="960"><br>
  <em>Autopilot Web 工作区</em>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/C-Clay-W/autopilot/main/.github/Autopilot-orca.png" alt="Autopilot CLI TUI 界面" width="960"><br>
  <em>Autopilot CLI TUI</em>
</p>

## 已知限制与平台边界

Autopilot 仍有已知限制，实际能力受操作系统、运行环境和工具链影响：

- Windows 不启用 OS 进程沙箱：`run_command`、后台 Job 等进程工具获准后以当前用户权限直接执行，审批只代表你接受该执行方式，不代表已隔离。macOS 继续使用 Seatbelt 沙箱，沙箱不可用时受隔离保护的命令照旧拒绝执行。
- 后台 Job 的停止依赖平台进程树与运行时支持。遇到进程脱离跟踪、平台接口不支持或环境权限不足时，停止结果可能失败，进程树也未必能被精确、完整地终止；不要仅凭根进程退出判断整棵进程树已停止。
- Windows 宿主执行与后台 Job 的进程树生命周期仍有未闭合的真实环境验收；macOS 沙箱实机验证目前暂缓。因此，自动化测试或单一环境的成功不能代表所有系统均已验证。
- Windows 下 `npm`/`npx`/`pnpm` 经受信 `node.exe` + CLI 脚本解析启动，不执行 `.cmd` shim，也不经 shell 拼接；受信 CLI 缺失时命令拒绝执行。

当前版本不提供 `/plan` 和 `/goal` 模式。`/plan` 属于较早期 Agent 工作流设计：先规划、再执行，用来降低当时模型能力有限时的执行风险。现阶段可直接使用默认 Edit/Agent 模式，并明确要求“只分析和规划，不修改任何文件”，获得同等的规划效果。`/goal` 模式当前也未实现。

## 安全与贡献

Trust、工具审批和 OS 沙箱各有职责，full_access 仍受路径、Schema 和破坏性命令门禁约束。保留重要项目备份，审查模型改动，不把本地 Web 直接暴露到公网。

欢迎 Issue 和 PR，描述复现、环境及相关验证，避免提交密钥和原始会话。公开分支由开发主线筛选同步，贡献经审查纳入开发主线后再同步。当前为早期版本，平台和沙箱限制见主包手册。

## 许可证

项目代码使用 [MIT](https://github.com/C-Clay-W/autopilot/blob/main/LICENSE)，第三方材料保留独立授权，见 [THIRD_PARTY_NOTICES.md](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/THIRD_PARTY_NOTICES.md)。
