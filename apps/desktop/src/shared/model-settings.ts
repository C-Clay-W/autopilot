// Desktop 模型设置仅开放安全状态、模型能力、固定目录与带修订保存。
import type { MainSettingsCategoryInput, UserSettingsStatus, WebSearchSettingsCategoryInput } from "@autopilot-agent/adapters";
export type MainSettingsInput = MainSettingsCategoryInput & Pick<UserSettingsStatus["main"], "provider">;
export type SearchSettingsInput = WebSearchSettingsCategoryInput;
import type { MainModelCapabilities, MainModelCapabilitiesInput } from "@autopilot-agent/adapters";
export type ModelSettingsStatus = Omit<UserSettingsStatus, "rag">;
export interface ModelSettingsBridge {
  read(): Promise<ModelSettingsStatus>;
  capabilities(value: MainModelCapabilitiesInput): Promise<MainModelCapabilities>;
  catalog(): Promise<{ models: string[]; source: "official" | "maintained" }>;
  save(revision: string, main: MainSettingsInput, search: SearchSettingsInput): Promise<ModelSettingsStatus>;
}
