// 桌面主进程校验表单 DTO，经 Adapters 分类服务持久化，只返回模型安全投影。
import { createNodeUserSettingsService, type UserSettingsStatus, type MainModelCapabilitiesInput } from "@autopilot-agent/adapters";
import type { MainSettingsInput, SearchSettingsInput } from "../shared/model-settings";

/** 判断外部值是否为普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 校验无空白控制字符的短模型或供应商字段。 */
function parseShortString(value: unknown, maximum = 240): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && value.trim() === value && !/[\s\x00-\x1f\x7f]/u.test(value) ? value : undefined;
}

/** 校验可选 Key；空字符串表示保留既有凭据。 */
function parseApiKey(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  return typeof value === "string" && value.length <= 4096 && !/[\s\x00-\x1f\x7f]/u.test(value) ? value : undefined;
}

/** 校验 HTTP(S) Base URL 并移除尾部斜杠，不接受 query、fragment 或内嵌凭据。 */
function parseBaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (!/^https?:$/u.test(url.protocol) || url.username || url.password || url.search || url.hash) return undefined;
    return value.replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

/** 校验主模型协议和预设；模型具体能力由 Adapter 复用 Core 解析。 */
function parseMain(value: unknown): MainSettingsInput {
  if (!isRecord(value) || Object.keys(value).some(function unknown(key) { return !["provider", "apiProtocol", "compatibilityPreset", "baseUrl", "model", "apiKey", "availableModels", "opusModel", "sonnetModel", "haikuModel", "subagentModel", "effort", "maxOutputTokens", "compactWindow", "timeoutMs", "alwaysThinkingEnabled"].includes(key); })) throw new Error("INVALID_SETTINGS_INPUT");
  const connection = parseMainModelCapabilitiesInput({ apiProtocol: value.apiProtocol, compatibilityPreset: value.compatibilityPreset, baseUrl: value.baseUrl, model: value.model });
  const provider = value.provider === "deepseek" || value.provider === "custom" ? value.provider : undefined;
  const baseUrl = parseBaseUrl(value.baseUrl);
  const model = parseShortString(value.model);
  const apiKey = parseApiKey(value.apiKey);
  const availableModels = Array.isArray(value.availableModels) ? value.availableModels.map(function modelId(item) { return parseShortString(item); }) : undefined;
  if (!provider || !baseUrl || !model || (connection.apiProtocol === "anthropic-messages" && ((provider === "deepseek" && baseUrl !== "https://api.deepseek.com/anthropic") || (provider === "custom" && baseUrl === "https://api.deepseek.com/anthropic"))) || (value.apiKey !== undefined && value.apiKey !== "" && !apiKey)
    || (value.availableModels !== undefined && !Array.isArray(value.availableModels))
    || (availableModels && (availableModels.length === 0 || availableModels.some(function missing(item) { return !item; }) || new Set(availableModels).size !== availableModels.length))
    || (value.effort !== undefined && !["auto", "none", "low", "medium", "high", "xhigh", "max"].includes(String(value.effort)))
    || (value.maxOutputTokens !== undefined && (!Number.isInteger(value.maxOutputTokens) || Number(value.maxOutputTokens) < 1 || Number(value.maxOutputTokens) > 1_000_000))
    || (value.compactWindow !== undefined && (!Number.isInteger(value.compactWindow) || Number(value.compactWindow) < 1 || Number(value.compactWindow) > 10_000_000))
    || (value.timeoutMs !== undefined && (!Number.isInteger(value.timeoutMs) || Number(value.timeoutMs) < 1_000 || Number(value.timeoutMs) > 600_000))
    || (value.alwaysThinkingEnabled !== undefined && typeof value.alwaysThinkingEnabled !== "boolean")) throw new Error("INVALID_SETTINGS_INPUT");
  for (const key of ["opusModel", "sonnetModel", "haikuModel", "subagentModel"]) {
    if (value[key] !== undefined && !parseShortString(value[key])) throw new Error("INVALID_SETTINGS_INPUT");
  }
  return { ...value, ...connection, provider, baseUrl, model, ...(apiKey ? { apiKey } : {}), ...(availableModels ? { availableModels: availableModels as string[] } : {}) } as MainSettingsInput;
}

/** 只允许能力预览所需的短连接字段，拒绝凭据、路径与能力覆盖注入。 */
function parseMainModelCapabilitiesInput(value: unknown): MainModelCapabilitiesInput {
  if (!isRecord(value) || Object.keys(value).some(function unknown(key) { return !["apiProtocol", "compatibilityPreset", "baseUrl", "model"].includes(key); })) throw new Error("INVALID_SETTINGS_INPUT");
  const apiProtocol = value.apiProtocol ?? "anthropic-messages";
  const baseUrl = parseBaseUrl(value.baseUrl);
  const model = parseShortString(value.model);
  const compatibilityPreset = value.compatibilityPreset;
  if (!baseUrl || !model || !["anthropic-messages", "openai-chat-completions", "openai-responses"].includes(String(apiProtocol))
    || (compatibilityPreset !== undefined && (apiProtocol === "anthropic-messages" || !["openai", "deepseek", "generic"].includes(String(compatibilityPreset))))) throw new Error("INVALID_SETTINGS_INPUT");
  return { apiProtocol, baseUrl, model, ...(compatibilityPreset ? { compatibilityPreset } : {}) } as MainModelCapabilitiesInput;
}

/** 校验独立 Search 连接与复用选择。 */
function parseSearch(value: unknown): SearchSettingsInput {
  if (!isRecord(value) || Object.keys(value).some(function unknown(key) { return !["enabled", "useMainKey", "provider", "baseUrl", "model", "apiKey"].includes(key); })) throw new Error("INVALID_SETTINGS_INPUT");
  const provider = value.provider === "deepseek" || value.provider === "openai-compatible" || value.provider === "xiaomi-mimo" ? value.provider : undefined;
  const baseUrl = parseBaseUrl(value.baseUrl);
  const model = parseShortString(value.model);
  const apiKey = parseApiKey(value.apiKey);
  if (typeof value.enabled !== "boolean" || typeof value.useMainKey !== "boolean" || !provider || !baseUrl || !model || (value.apiKey !== undefined && value.apiKey !== "" && !apiKey)) throw new Error("INVALID_SETTINGS_INPUT");
  return { enabled: value.enabled, useMainKey: value.useMainKey, provider, baseUrl, model, ...(apiKey ? { apiKey } : {}) };
}



/** 丢弃与当前表单无关的 RAG 连接。 */
function project({ revision, main, search, diagnostics }: UserSettingsStatus) {
  return { revision, main, search, diagnostics };
}

/** 限定参数数量和大小，错误只返回固定码，已有搜索端点始终取自文件。 */
export async function modelSettingsRequest(method: string, args: unknown[], service = createNodeUserSettingsService()) {
  try {
    if (method === "modelRead" && !args.length) return project(service.getStatus());
    if (method === "modelCatalog" && !args.length) return await service.refreshMainModelCatalog();
    if (Buffer.byteLength(JSON.stringify(args)) > 32768) throw new Error("INVALID_SETTINGS_INPUT");
    if (method === "modelCapabilities" && args.length === 1) return service.getMainModelCapabilities(parseMainModelCapabilitiesInput(args[0]));
    if (method === "modelSave" && args.length === 3 && typeof args[0] === "string" && /^[a-f0-9]{64}$/u.test(args[0])) {
      const status = service.getStatus();
      if (status.revision !== args[0]) throw new Error("SETTINGS_CHANGED");
      const search = parseSearch(args[2]);
      if (search?.provider !== status.search.provider || search.baseUrl !== status.search.baseUrl || search.model !== status.search.model) throw new Error("INVALID_SETTINGS_INPUT");
      const { provider: _label, ...main } = parseMain(args[1]);
      await service.saveMainCategory({ main, search }, args[0], "search-provider");
      return project(service.getStatus());
    }
    throw new Error("DESKTOP_IPC_DENIED");
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    throw new Error(/^(?:SETTINGS_[A-Z_]+|INVALID_SETTINGS_INPUT|DESKTOP_IPC_DENIED)$/u.test(message) ? message : "MODEL_SETTINGS_FAILED");
  }
}
