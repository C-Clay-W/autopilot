# Autopilot 启动指南

本指南适用于 Autopilot 0.5.0。命令均从项目根目录执行，单独安装 CLI 或使用 Desktop 安装包可直接跳到对应章节。

| 想做什么 | 从哪里开始 | 启动后看到什么 |
|---|---|---|
| 在终端里让 AP 处理项目 | 用 npm 安装 CLI，进入项目运行 `ap` | 终端对话界面 |
| 开发或调试 CLI | 构建源码，用 Node 运行 CLI 入口 | 同一个终端界面，也支持纯文本和 JSONL |
| 在浏览器里使用 Chat 或 Work | 从源码启动 Web 开发服务器，或构建后运行 | 浏览器中的本地工作台 |
| 用 Work 对话、并排操作终端或交给主控派工 | 打开已安装的 Desktop，或从源码运行 `npm run desktop` | 桌面窗口里的 Work、Parallel 和 Orchestration |

## CLI

**npm 0.5.0** 使用本机 Node.js 与 npm，可使用 Node 26。

```bash
npm install -g autopilot-agent@0.5.0
ap --help
ap
```

`autopilot` 和 `ap` 是同一入口。首次进入项目按提示确认工作区信任，再输入需求。要继续与已有会话对话，用 `ap chat --session <会话ID>`；要恢复可继续的原任务，用 `ap resume --session <会话ID>`。脚本可用 `ap chat "概括这个项目的目录结构" --output text`，逐事件读取则用 `--output jsonl`。首次信任请在交互终端完成。

**源码版**先完成下面的依赖准备和共享包构建，再从仓库根运行 CLI。

```bash
npm run build -w apps/cli
node apps/cli/dist/main.js --help
node apps/cli/dist/main.js chat --workspace-root "/path/to/your/project"
```

最后一行换成自己的项目路径。源码更新后重新构建受影响的包；使用这个入口可以直接运行刚编译的 CLI。

## 源码准备

仅安装 npm CLI 或已有 Desktop 安装包时可以跳过本节。源码工程使用 npm workspaces。完整工程包含 Electron Forge，需要 Node.js 22.13 或更高版本，可使用 Node 26。在目标系统安装依赖。

```bash
git clone https://github.com/C-Clay-W/autopilot.git
cd autopilot
node --version
npm --version
npm ci
```

以下源码命令均从仓库根执行。Windows PowerShell 遇到 npm.ps1 执行策略限制时可直接使用 `npm.cmd`。CLI 和 Web 首次启动前依次构建共享包：

```bash
npm run build -w packages/core
npm run build -w packages/adapters
npm run build -w packages/presentation
```

## Web

Web 随 Git 源码提供。完成共享包构建后，开发时运行：

```bash
npm run dev -w apps/web -- --hostname 127.0.0.1
```

保留运行命令的终端，打开它打印的地址，通常是 `http://127.0.0.1:3000`。在设置页配置主模型。Chat 可对话和处理临时附件，Work 需先选择并信任本机项目，再进行文件和命令操作。停止本地服务可在原终端按 Ctrl+C。

要启动生产服务，先停止占用同一端口的开发服务，再运行：

```bash
npm run build -w apps/web
npm run start -w apps/web
```

0.5.0 的 `prestart` 会补齐缺失的共享包和 Web 生产产物。更新已有源码后，请手动执行 `build` 再启动。

生产启动脚本默认监听本机回环地址。开发和生产入口都可以在命令末尾传入端口，例如 `npm run start -w apps/web -- --port 3100`。

## Desktop

**已有安装包。** Windows x64 双击 `AutopilotDesktopSetup-<版本>-x64.exe`，选好目录并安装，然后从开始菜单打开 Autopilot Desktop。Apple 芯片 Mac 如取得对应 DMG，打开后将应用拖入「应用程序」，再从那里启动。使用安装包时无需自行安装 Node。GitHub 的 Source code ZIP 是源码压缩包，使用它请走下面的源码步骤。

0.5.0 的安装包提供 Work、Parallel 和 Orchestration。Work 插件 0.5.0 随 Desktop 提供，首次启动自动离线安装。

**从源码启动。** 工程命令在 Node 22.13+ 上运行，终端里的 AP 可单独使用 Node 20.20.2。准备好两个运行时，先执行下面的浏览器准备命令。使用 Parallel 或 Orchestration 时，接着运行 `npm run desktop`；首次使用 Work 时，先跳到[Work 插件安装步骤](#work-插件安装卸载与更新)。Windows 固定运行时的准备命令和 macOS 路径见[桌面构建说明](https://github.com/C-Clay-W/autopilot/blob/main/agent/docs/BUILD.md#desktop)。

```bash
npm run prepare:browser -w apps/desktop
```

首次准备会下载并校验浏览器驱动，已有匹配资源时可跳过。`npm run desktop` 会先构建共享包与 CLI，再启动 Electron Forge。保留该终端，等桌面窗口打开。Forge 开发服务使用 3177 端口。已有最新共享包和 CLI、只改了桌面界面时，也可用 `npm run start -w apps/desktop`。共享包或 CLI 更新后，退出窗口并重新运行根目录的 `npm run desktop`。

- **Work** 用于在本地项目中与 AP 对话。按[下节](#work-插件安装卸载与更新)安装或启用后，在 Work 选择目录、确认信任、点击「新建对话」。展开文件夹可打开同一台机器上的 Web Work 历史，在可写聊天中发送新消息。
- **Parallel** 适合自己操作多个终端。选择智能体、双终端或四终端布局，再选择项目目录进入。Freedom 会打开空白 Shell，可自行输入 `ap`。要使用 Claude Code、Codex、OpenCode 或 CodeBuddy，请先在本机安装相应 CLI，再点「重新检测」。
- **Orchestration** 适合把目标交给 AP 主控。选择项目、输入任务，主控可以拆分工作并派给执行者。审批请求会显示在该工作区，下次可从任务历史接回主控会话。
- **内置浏览器** 从 Desktop 的浏览器面板打开，可查看网页、localhost 和本地 HTML/Markdown。需要让 AP 操作页面时，按桌面审批提示授权。

### Work 插件安装、卸载与更新

**干净源码。** 如果已启动 Desktop，先正常退出窗口并结束原启动命令。完成上面的独立 Node、浏览器资源、依赖安装和 Core、Adapters、Presentation 构建后，再在仓库根按顺序执行：

```bash
npm run prepare:work-plugin -w apps/desktop
npm run desktop
```

第一行只生成本地归档和兼容清单，不会自动安装。启动后进入「设置 → Work 插件」，点击「安装 Work」，核对版本和完整命令，在下方终端按 Enter。成功后点击「重新启动」，完整重启后才显示 Work。普通源码启动不会自动准备插件；若 `apps/desktop/package.json` 中没有此脚本，该源码版本不支持这条路径。

**随附 Work 的安装包。** 首次启动会离线安装匹配插件，无需运行源码命令。升级 Desktop 并打开新版时，会自动升级已安装的受管插件。手动安装或重新安装时，从「设置 → Work 插件」点击「安装 Work」，在下方终端按 Enter；安装完成后重启。

**更新。** 在同一页点击「检查更新」，有兼容新版时核对版本，再点击「更新 Work」。点击即开始安装更新，完成后完整重启。安装版使用随包提供的兼容版本，取得新版插件需更新 Desktop。源码版修改 Work 后先退出 Desktop，重新准备开发包再启动；插件版本变化时检查更新，同版本重新打包则先移除并重启，再重新安装并重启。没有兼容版本时可继续使用 Parallel 和 Orchestration。

**卸载。** 点击「移除 Work」并完整重启。卸载只清理插件安装文件和管理记录，保留工作区、会话历史及其他插件，之后启动不会自动装回。需要恢复时在同一页重新安装。手动安装可用 Ctrl+C 或「中断安装」停止，失败后点击「重试」，再按 Enter。

## 模型配置与首次检查

CLI、Web 和 Desktop 中的 AP 使用用户级配置。Windows 位于 `%USERPROFILE%\.autopilot\settings.json`，macOS/Linux 位于 `~/.autopilot/settings.json`。可以在 Web 设置页保存，也可以创建标准 JSON 文件。使用 Anthropic Messages 默认连接时，替换下例中的占位值：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.anthropic.com",
    "ANTHROPIC_API_KEY": "YOUR_API_KEY"
  },
  "model": "YOUR_MODEL_ID"
}
```

OpenAI Responses、Chat Completions 连接需要显式指定协议、模型和凭据引用。具体字段和示例见 [CLI 参考](CLI-Reference.md)。搜索、Embedding、Rerank、PDF/OCR 可按需配置。模型服务费用由所选服务商收取。

| 现象 | 检查方法 |
|---|---|
| CLI 打不开或找不到共享包 | 用 `node --version` 核对 CLI 运行时，源码版按顺序重建共享包和 CLI |
| 模型连接失败 | 在已信任的项目中运行 `ap doctor` 检查本机配置。`ap doctor --connectivity` 向主连接地址发不带凭据、模型或正文的 HEAD 请求，401 或 404 也会显示可达。要验证 Key 和模型能否使用，可发一次实际请求，如 `ap chat "只回复 OK" --output text`。 |
| Web 打不开 | 看终端打印的地址和端口；生产模式先构建 Web，再运行 start |
| Desktop 窗口打开，但 AP 终端启动失败 | 核对独立 Node 20 和 CLI 构建产物，再从仓库根运行 `npm run desktop` |
| Desktop 缺少浏览器资源 | 重新运行 `npm run prepare:browser -w apps/desktop`，成功后重启 |
| 项目写入或命令等待确认 | 核对项目目录、首次信任和当前审批。Windows 命令在宿主按当前用户权限运行，没有操作系统进程沙箱；macOS 的受控执行使用 Seatbelt |

公开仓库的 `agent/docs/BUILD.md` 提供桌面打包和各包构建明细。命令与配置详见 [CLI 参考](CLI-Reference.md)，开发宿主时可查 [Core API](Core-API.md)。
