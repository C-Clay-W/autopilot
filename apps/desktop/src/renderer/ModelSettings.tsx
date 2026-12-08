// Desktop 模型设置用本地 shadcn 控件呈现主连接、高级字段和搜索，通过受限桥保存。
import { useEffect, useState, type FormEvent } from "react";
import { WEB_SEARCH_DATA_FLOW_NOTICE } from "@autopilot-agent/presentation";
import type { MainModelCapabilities } from "@autopilot-agent/adapters";
import type { MainSettingsInput, SearchSettingsInput } from "../shared/model-settings";
import { Button } from "./components/ui/button";
import { Card, CardHeader, CardContent } from "./components/ui/card";
import { Alert } from "./components/ui/alert";
import { Input } from "./components/ui/input";
import { Checkbox } from "./components/ui/checkbox";
import { Textarea } from "./components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import type { ModelSettingsStatus } from "../shared/model-settings";
/** Search 连接供应商的只读展示名；连接本体由 settings.json 唯一决定。 */
const SEARCH_PROVIDER_LABELS: Record<SearchSettingsInput["provider"], string> = {
  deepseek: "DeepSeek",
  "openai-compatible": "OpenAI Responses 兼容",
  "xiaomi-mimo": "小米 MiMo",
};

/** 只有 DeepSeek 官方 Anthropic 主地址允许 Search 复用主 Key。 */
function canReuseMainSearchKey(main?: MainSettingsInput): boolean {
  return Boolean(main?.provider === "deepseek" && (main.apiProtocol ?? "anthropic-messages") === "anthropic-messages" && main.baseUrl === "https://api.deepseek.com/anthropic");
}

/** 用本地 Radix 选择器渲染有名称、可键盘操作的表单字段。 */
function Choice({ label, value, options, change, disabled }: {
  label: string; value: string; options: [string, string][]; change(value: string): void; disabled?: boolean;
}) {
  return <div className="space-y-2"><span>{label}</span><Select value={value} onValueChange={change} disabled={disabled}>
    <SelectTrigger aria-label={label} className="w-full min-w-0"><SelectValue /></SelectTrigger>
    <SelectContent>{options.map(function item([id, name]) { return <SelectItem key={id} value={id}>{name}</SelectItem>; })}</SelectContent>
  </Select></div>;
}

/** 分别维护已读修订和未保存的表单。 */
export function ModelSettings() {
  const bridge = window.autopilotDesktop.modelSettings;
  const [status, setStatus] = useState<ModelSettingsStatus>();
  const [main, setMain] = useState<MainSettingsInput>();
  const [mainCapabilities, setMainCapabilities] = useState<MainModelCapabilities>();
  const [capabilityError, setCapabilityError] = useState("");
  const [search, setSearch] = useState<SearchSettingsInput>();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [replacingMainKey, setReplacingMainKey] = useState(false);
  const [modelCatalogNotice, setModelCatalogNotice] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [modelsText, setModelsText] = useState("");
  /** 已保存 Key 以灰色密码掩码展示；进入更换模式才允许输入新 Key。 */
  const mainKeyLocked = Boolean(status?.main.configured) && !replacingMainKey;

  /** 进入/退出主模型 Key 更换模式；退出时清空半输入的新 Key，留空保存即保留现有 Key。 */
  function toggleReplaceMainKey(): void {
    setReplacingMainKey((current) => !current);
    setMain((draft) => {
      if (!draft || !replacingMainKey) return draft;
      const { apiKey, ...rest } = draft;
      void apiKey;
      return rest;
    });
  }

  /** 只用安全投影重建草稿。 */
  function applyStatus(data: ModelSettingsStatus) {
    const { configured: _main, ...draft } = data.main;
    const { configured: _search, ...searchDraft } = data.search;
    setStatus(data);
    setMain(draft);
    setModelsText((draft.availableModels ?? []).join("\n"));
    setSearch(searchDraft);
    setReplacingMainKey(false);
  }
  /** 用户可在冲突后显式放弃旧草稿并重新读取。 */
  async function reload() {
    setBusy(true);
    setError("");
    setSaved(false);
    try { applyStatus(await bridge.read()); }
    catch { setError("读取模型配置失败，请检查用户配置后重新读取。"); }
    finally { setBusy(false); }
  }
  useEffect(function mount() { void reload(); }, []);
  /** 预览只传四个连接字段，旧结果在草稿变化后忽略。 */
  async function loadMainCapabilities(draft: MainSettingsInput, signal: AbortSignal) {
    try {
      const { apiProtocol, compatibilityPreset, baseUrl, model } = draft;
      const result = await bridge.capabilities({ apiProtocol, compatibilityPreset, baseUrl, model });
      if (!signal.aborted) setMainCapabilities(result);
    } catch { if (!signal.aborted) setCapabilityError("请检查模型、协议和地址。"); }
  }
  /** 模型连接变化时重新解析受信能力；手填模型时合并短时间内的连续输入。 */
  function watchMainCapabilities(): (() => void) | undefined {
    setMainCapabilities(undefined);
    setCapabilityError("");
    if (!main) return;
    const controller = new AbortController();
    const timer = setTimeout(function load() { void loadMainCapabilities(main, controller.signal); }, 200);
    return function cancel() { clearTimeout(timer); controller.abort(); };
  }

  useEffect(watchMainCapabilities, [main?.apiProtocol, main?.compatibilityPreset, main?.baseUrl, main?.model]);

  /** 更新主连接草稿并在连接不支持时取消搜索的主 Key 复用。 */
  function changeMain(value: MainSettingsInput): void {
    setMain(value);
    if (!canReuseMainSearchKey(value) && search?.useMainKey) setSearch({ ...search, useMainKey: false });
    setSaved(false);
    setModelCatalogNotice("");
  }

  /** 主动刷新 DeepSeek 模型目录；成功与回退都给出明确来源反馈，不再静默替换 datalist。 */
  async function refreshModelCatalog(): Promise<void> {
    if (!main || refreshingModels) return;
    setRefreshingModels(true);
    setError("");
    try {
      const data = await bridge.catalog();
      const models = data.models ?? [];
      setMain({ ...main, availableModels: models });
      setModelsText(models.join("\n"));
      const sourceText = data.source === "official" ? "已从 DeepSeek 官方获取" : "上游不可用，使用维护目录";
      setModelCatalogNotice(`${sourceText} ${models.length} 个模型：${models.join("、")}`);
    } catch (cause) {
      setModelCatalogNotice("");
      setError(cause instanceof Error ? cause.message : "模型列表刷新失败，仍可手动填写。");
    }
    finally { setRefreshingModels(false); }
  }

  /** 使用读取时的修订保存，冲突保留当前草稿。 */
  async function saveMain(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!status || !main || !search || busy) return;
    setBusy(true);
    setSaved(false);
    setError("");
    try { applyStatus(await bridge.save(status.revision, main, search)); setSaved(true); }
    catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      setError(message.includes("SETTINGS_CHANGED") ? "配置已被其他进程修改。草稿已保留，重新读取会载入最新配置。" : message.includes("SETTINGS_KEY_REQUIRED") ? "此连接需要填写新的 API Key。" : "保存失败，请检查连接、模型及高级字段。");
    } finally { setBusy(false); }
  }

  const locked = busy || refreshingModels;
  const candidates = main?.availableModels ?? [];
  const selected = main ? candidates.indexOf(main.model) : -1;
  const field = "flex min-w-0 flex-col gap-2";
  const grid = "grid gap-x-5 gap-y-4 md:grid-cols-2";
  /** 在应用层更换供应商时沿用 Web 的协议与默认地址映射。 */
  function changeProvider(provider: string) {
    if (!main) return;
    const anthropic = main.apiProtocol === "anthropic-messages";
    changeMain({ ...main, provider: provider as MainSettingsInput["provider"], effort: "auto",
      ...(provider === "deepseek" ? { baseUrl: anthropic ? "https://api.deepseek.com/anthropic" : "https://api.deepseek.com/v1", compatibilityPreset: anthropic ? undefined : "deepseek" } : {}) });
  }
  /** 按协议重置草稿的思考强度和兼容预设。 */
  function changeProtocol(value: string) {
    if (!main) return;
    const anthropic = value === "anthropic-messages";
    changeMain({ ...main, apiProtocol: value as MainSettingsInput["apiProtocol"], effort: "auto",
      compatibilityPreset: anthropic ? undefined : main.compatibilityPreset ?? (main.provider === "deepseek" ? "deepseek" : undefined),
      ...(main.provider === "deepseek" ? { baseUrl: anthropic ? "https://api.deepseek.com/anthropic" : "https://api.deepseek.com/v1" } : {}) });
  }
  return <section aria-label="模型配置" className="space-y-4">
    <header className="flex items-center justify-between gap-4"><h2 className="text-lg font-semibold">模型配置</h2>
      <Button variant="outline" size="sm" disabled={locked} onClick={reload}>重新读取配置</Button></header>
    {error && <Alert className="text-error">{error}</Alert>}
    {saved && <Alert role="status" className="text-success">主模型配置已保存</Alert>}
    {!status && !error && <p role="status" className="text-muted">正在读取模型配置…</p>}
    {status?.diagnostics.map(function diagnostic(item) { return <Alert key={item.code + item.field}>权限配置提示 · {item.code} {item.field}</Alert>; })}
    {main && search && status && <form onChange={function dirty() { setSaved(false); }} onSubmit={saveMain}>
      <fieldset disabled={locked} className="min-w-0 space-y-4">
        <Card><CardHeader><div className="flex items-center justify-between"><h3 className="font-semibold">主模型</h3>
          <span className="text-xs text-muted">{status.main.configured ? "Key 已配置" : "Key 未配置"}</span></div></CardHeader>
          <CardContent className="space-y-4"><div className={grid}>
            <Choice label="供应商" value={main.provider} change={changeProvider} options={[["deepseek", "DeepSeek"], ["custom", "自定义服务"]]} />
            <Choice label="API 协议" value={main.apiProtocol ?? "anthropic-messages"} change={changeProtocol} options={[["anthropic-messages", "Anthropic Messages"], ["openai-chat-completions", "Chat Completions"], ["openai-responses", "Responses"]]} />
            {main.apiProtocol !== "anthropic-messages" && <Choice label="兼容预设" value={main.compatibilityPreset ?? "default"} options={[["default", "沿用无预设配置"], ["openai", "OpenAI"], ["deepseek", "DeepSeek"], ["generic", "通用兼容"]]} change={function preset(value) { changeMain({ ...main, compatibilityPreset: value === "default" ? undefined : value as MainSettingsInput["compatibilityPreset"], effort: "auto" }); }} />}
            <Choice label="当前模型" value={selected < 0 ? "custom" : String(selected)} options={[...candidates.map(function candidate(id, index): [string, string] { return [String(index), id]; }), ["custom", "手动填写模型 ID"]]} change={function model(value) { changeMain({ ...main, model: value === "custom" ? "" : candidates[Number(value)], effort: "auto" }); }} />
            {selected < 0 && <label className={field}>自定义模型 ID<Input required maxLength={240} value={main.model} onChange={function custom(event) { changeMain({ ...main, model: event.target.value, effort: "auto" }); }} /></label>}
            <label className={field + " md:col-span-2"}>Base URL<Input type="url" required maxLength={2048} value={main.baseUrl} onChange={function address(event) { changeMain({ ...main, baseUrl: event.target.value, effort: "auto" }); }} /></label>
          </div><div className="flex flex-wrap items-end gap-2">
            <label className={field + " min-w-48 flex-1"}>主模型 API Key<Input type="password" autoComplete="new-password" maxLength={4096} disabled={mainKeyLocked} required={!status.main.configured} value={main.apiKey ?? ""} placeholder={mainKeyLocked ? "已保存，不回显" : "输入当前连接的 Key"} onChange={function key(event) { setMain({ ...main, apiKey: event.target.value }); }} /></label>
            {status.main.configured && <Button type="button" variant="outline" onClick={toggleReplaceMainKey}>{replacingMainKey ? "取消更换" : "更换 Key"}</Button>}
            <Button type="button" variant="outline" disabled={locked || main.provider !== "deepseek"} onClick={refreshModelCatalog}>{refreshingModels ? "刷新中…" : "刷新模型列表"}</Button></div>
            <p className="text-xs text-muted">更换地址或协议后需填写对应连接的 Key。</p>
            {modelCatalogNotice && <Alert role="status">{modelCatalogNotice}</Alert>}
            {capabilityError && <Alert className="text-error">{capabilityError}</Alert>}
            {mainCapabilities && <p role="status" className="text-xs text-muted">工具调用 · {mainCapabilities.supportsToolCalls ? "支持" : "当前模型不支持，请更换模型或协议"}</p>}
          </CardContent></Card>
        <Card><CardHeader><Button type="button" variant="ghost" className="w-full justify-between" aria-expanded={advancedOpen} aria-controls="model-advanced" onClick={function toggle() { setAdvancedOpen(!advancedOpen); }}>高级配置<span aria-hidden="true">{advancedOpen ? "−" : "+"}</span></Button></CardHeader>
          {advancedOpen && <CardContent id="model-advanced" className={grid}>
            <label className={field + " md:col-span-2"}>可选模型（每行一个）<Textarea rows={4} value={modelsText} onChange={function models(event) { setModelsText(event.target.value); setMain({ ...main, availableModels: event.target.value.split(/\r?\n/u).filter(Boolean) }); }} /></label>
            {(["opusModel", "sonnetModel", "haikuModel", "subagentModel"] as const).map(function alias(key) { return <label key={key} className={field}>{key === "subagentModel" ? "子 Agent 模型" : key.replace("Model", " 别名模型")}<Input maxLength={240} value={main[key] ?? ""} onChange={function change(event) { setMain({ ...main, [key]: event.target.value || undefined }); }} /></label>; })}
            <Choice label="思考强度" disabled={!mainCapabilities} value={main.effort ?? "auto"} options={["auto", ...(mainCapabilities?.supportedReasoningEfforts ?? [])].map(function effort(id) { return [id, id]; })} change={function effort(value) { setSaved(false); setMain({ ...main, effort: value as MainSettingsInput["effort"] }); }} />
            {([["maxOutputTokens", "单次最大输出 Token", 1, 1000000], ["compactWindow", "自动压缩窗口（Token）", 1, 10000000], ["timeoutMs", "请求超时（ms）", 1000, 600000]] as const).map(function number([key, label, min, max]) { return <label className={field} key={key}>{label}<Input type="number" min={min} max={max} value={main[key] ?? ""} onChange={function change(event) { setMain({ ...main, [key]: event.target.value ? Number(event.target.value) : undefined }); }} /></label>; })}
            {main.apiProtocol === "anthropic-messages" && <label className="flex items-center gap-3"><Checkbox checked={!!main.alwaysThinkingEnabled} onCheckedChange={function thinking(value) { setSaved(false); setMain({ ...main, alwaysThinkingEnabled: value === true }); }} />始终启用思考</label>}
          </CardContent>}</Card>
        <Card><CardHeader><h3 className="font-semibold">网络搜索</h3></CardHeader><CardContent className="space-y-4">
          <label className="flex items-center gap-3"><Checkbox checked={search.enabled} onCheckedChange={function enable(value) { setSaved(false); setSearch({ ...search, enabled: value === true }); }} />启用网络搜索</label>
          {search.enabled && <>{canReuseMainSearchKey(main) && <label className="flex items-center gap-3"><Checkbox checked={search.useMainKey} onCheckedChange={function reuse(value) { setSaved(false); setSearch({ ...search, useMainKey: value === true }); }} />复用 DeepSeek 官方主 Key</label>}
            {!search.useMainKey && <div className={grid}>{[["搜索供应商", SEARCH_PROVIDER_LABELS[search.provider]], ["搜索模型", search.model], ["Search Base URL", search.baseUrl]].map(function connection([label, value]) { return <label key={label} className={field}>{label}<Input readOnly value={value} /></label>; })}
              <label className={field}>Search API Key<Input type="password" autoComplete="new-password" maxLength={4096} required={!status.search.configured || status.search.useMainKey} value={search.apiKey ?? ""} placeholder={status.search.configured && !status.search.useMainKey ? "留空保留已保存的 Key" : "输入独立搜索 Key"} onChange={function key(event) { setSearch({ ...search, apiKey: event.target.value }); }} /></label>
              <p className="text-xs text-muted md:col-span-2">搜索连接取自用户 settings.json；可在此更换 Key。</p></div>}
            <p className="text-xs leading-5 text-muted">{WEB_SEARCH_DATA_FLOW_NOTICE}</p></>}
        </CardContent></Card>
        <div className="flex justify-end"><Button type="submit" disabled={locked || !mainCapabilities?.supportsToolCalls}>{busy ? "正在保存…" : "保存主模型"}</Button></div>
      </fieldset></form>}
  </section>;
}
