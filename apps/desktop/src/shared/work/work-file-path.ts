// 文件树、消息链接和宿主读取共用同一相对路径与文本类型规则。
/** 拒绝设备路径、备用数据流和会被 Windows 重写的路径段。 */
export function validWorkPath(value:unknown):value is string {
  return typeof value==="string" && value.length>0 && value.length<=4096 && value.split("/").every(function safe(part){
    return !!part && !/[\\:<>"|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);
  });
}
/** 首版仅渲染 Markdown 或常用源码、配置文件。 */
export function workFileKind(path:string){
  if(/\.(?:md|markdown)$/i.test(path))return "markdown";
  if(/\.(?:[cm]?[jt]sx?|jsonc?|html?|css|scss|less|vue|svelte|py|rb|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|bash|ps1|bat|cmd|sql|ya?ml|toml|xml|ini|lua|dart|r|graphql)$/i.test(path) || /(?:^|\/)(?:Dockerfile|Makefile)$/i.test(path))return "code";
}
