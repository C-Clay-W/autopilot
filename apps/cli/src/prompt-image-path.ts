/** 普通 CLI 用户明确提交图片路径时，读取有界图片字节交给会话附件链。 */
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { createNodeExternalPermissionProjector } from "@autopilot-agent/adapters";
import { externalRuleCoversRule } from "@autopilot-agent/core";

const imageExtension = /\.(?:png|jpe?g|webp|gif)$/iu;
const leadingRequest = /^(?:(?:请(?:帮我)?|帮我)\s*)?(?:看一眼|看一下|看一看|查看|看[看图]?|识别|分析|描述|读图|(?:inspect|analy[sz]e|describe|look at)\b)\s*(?:(?:这[张幅]图(?:片)?|图(?:片)?)(?=[\s:："“'])\s*[:：]?|[:：])?\s*/iu;
const trailingRequest = /^\s*(?:[,，:：]\s*)?(?:(?:请(?:帮我)?|帮我)\s*)?(?:看|识别|分析|描述|读图|这(?:是(?:什么|哪)|[个张幅](?:图|照片))|图(?:里|中|上)|inspect\b|analy[sz]e\b|describe\b|look at\b|what\b)/iu;

/** 只从输入开头的附件式路径或明确看图指令中提取一张本机图片。 */
function extractImagePath(content: string): string | undefined {
  const input = content.trim();
  const firstLine = input.split(/\r?\n/u, 1)[0]!;
  const followingText = input.slice(firstLine.length).trimStart();
  const requested = leadingRequest.exec(firstLine);
  // 看图动词必须在输入开头并紧邻路径，日志、代码和正文中的普通路径引用保持文本。
  for (const candidate of requested ? [firstLine, firstLine.slice(requested[0].length)] : [firstLine]) {
    const match = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|“([^”\r\n]+)”|((?:[A-Za-z]:[\\/]|[.]{0,2}[\\/])[^"<>|?*\r\n]+?\.(?:png|jpe?g|webp|gif))|([^@\s"'<>|?*\r\n]+?\.(?:png|jpe?g|webp|gif)))(?=$|\s|[,，:：])/iu.exec(candidate);
    const imagePath = match?.slice(1).find(Boolean);
    if (!imagePath || !imageExtension.test(imagePath) || !match) continue;
    const rest = candidate.slice(match[0].length).trim() || (candidate === firstLine ? followingText : "");
    if (candidate === firstLine && rest && !trailingRequest.test(rest)) continue;
    // 排除远程、设备或备用数据流路径；本机盘符必须有绝对路径分隔符。
    if (!/^[\\/]{2}|\0|:/u.test(imagePath.replace(/^[A-Za-z]:[\\/]/u, ""))) return imagePath;
  }
  return undefined;
}

/** 只打开用户选中的常规本机文件；外部 Read 的 ask/deny 仍会阻止自动附加。 */
export async function readPromptImagePath(content: string, workspaceRoot: string): Promise<{ name: string; bytes: Uint8Array } | undefined> {
  const imagePath = extractImagePath(content);
  if (!imagePath) return undefined;
  const target = path.resolve(workspaceRoot, imagePath);
  const relative = path.relative(workspaceRoot, target);
  if (!path.isAbsolute(imagePath) && (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) throw new Error("CLI_IMAGE_PATH_DENIED");
  const canonicalTarget = await realpath(target);
  if (path.relative(target, canonicalTarget) !== "") throw new Error("CLI_IMAGE_PATH_DENIED");
  const restrictions = await createNodeExternalPermissionProjector().read(workspaceRoot);
  const readRule = `Read(${canonicalTarget})`;
  if (restrictions.restricted || [...restrictions.deny, ...(restrictions.ask ?? [])].some(function blocks(rule) { return externalRuleCoversRule(rule, readRule); })) throw new Error("CLI_IMAGE_PATH_DENIED");
  const info = await lstat(canonicalTarget);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("CLI_IMAGE_PATH_DENIED");
  const file = await open(canonicalTarget, "r");
  try {
    const { size, dev, ino } = await file.stat();
    if (dev !== info.dev || ino !== info.ino || size < 1 || size > 20 * 1024 * 1024) throw new Error("CLI_IMAGE_INVALID");
    const bytes = Buffer.alloc(size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== size || path.relative(target, await realpath(target)) !== "") throw new Error("CLI_IMAGE_INVALID");
    return { name: path.basename(canonicalTarget), bytes: bytes.subarray(0, bytesRead) };
  } finally {
    await file.close();
  }
}
