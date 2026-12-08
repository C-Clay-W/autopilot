# Desktop Work 插件兼容清单

Desktop 0.5.0 内置真实会话插件 Work 0.5.0。首次启动时从本地归档安装并启用，支持对话、图片、文件、Diff、分叉和协作。管理入口位于「设置 → Work 插件」，安装根为 `~/.autopilot/plugins/desktop-work-plugin/`。

## 普通开发入口

仓库依赖与共享包公开产物按 Desktop 原启动要求准备好后，在仓库根执行：

```powershell
npm run prepare:work-plugin --workspace=@autopilot-agent/desktop
npm start --workspace=@autopilot-agent/desktop
```

第一条命令独立编译、真实 `npm pack`，在 `.local/work-plugin-candidates/` 新建候选，并在归档外写 `.local/work-plugin-development.json`。它从实际归档的 SHA-512 和 `files.json` 的 SHA-256 固定开发信任根；不从下载包推断官方身份。第二条是普通 Desktop，未设置 S3 样例窗口开关，不需要 Web 基线或 Next 服务。进入「设置 → Work 插件 → 安装 Work」，按钮下方终端已预填精确命令并聚焦，按 Enter 才安装。失败保留输出，点击重试再等一次 Enter。开发清单只能由未打包的 Desktop 使用，页面明确标注开发候选。

成功显示「已安装，待重启启用」，可稍后重启或立即重启。只有完整重启后实际导入已安装 JS/CSS 并挂载，顶层才开放 Work。开发版重启经过原退出确认和收尾，由 Forge 的原 restart handler 重开应用并保留开发服务器；发行版使用 Electron relaunch。

「移除 Work」适用于已启用、待启用以及有可信所有权标识的损坏安装。先显示「待重启移除」，稍后重启期间保留当前页面，冷启动清除该插件的版本目录、归档副本、暂存、安装锁和管理/激活记录。保留会话历史、工作区、其他插件和源候选。未知同名目录、链接或不可信路径不接管；失败保留记录，可修复受管路径后重试移除。移除后可重新安装。

## 发行包与兼容性

Windows 和 macOS 安装包从 `resources/bundled-work.tgz` 加载同一份 Work。配套的 `resources/work-compatibility.json` 使用 `bundled:` 来源，记录精确的插件版本、Desktop 版本、归档 SHA-512 及文件清单摘要。安装前会核对包身份、Host API、权限、归档和入口文件。该版本无需另行从 npm 安装。

制作新的随包版本时，在构建共享包后运行 `npm run prepare:bundled-work -w apps/desktop`，将生成的归档与兼容清单成对交给两个平台。安装版升级时从随附清单选取兼容版本。手动卸载后需在设置页选择重新安装。

## 开发样例

`work-session/` 是正式 Work 页面，`work-sample/` 保留 Host API 1 回放样例及独立开发版本号。样例的权限和兼容声明仅针对开发宿主。
