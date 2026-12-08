# Work 插件开发样例

这个固定回放页面使用 Host API 1，便于调试插件加载、观察、取消和快照。真实项目对话由同级的 `work-session/` 提供。

在仓库根构建共享包后运行 `npm run pack:work-plugin -w apps/desktop`，可生成开发样例归档并核验文件清单。样例有独立的开发版本号；Desktop 0.5.0 安装包加载的是 Work 0.5.0。普通开发及随包构建步骤见[插件说明](../README.md)。
