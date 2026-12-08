// Work 设置只公开固定安装动作和状态，不接收命令、路径、下载地址或包版本。
export const WORK_INSTALL_CHANNEL = "desktop:work-install:v1";
export interface WorkInstallState {
  status: "absent" | "ready" | "installing" | "failed" | "installed" | "remove-pending";
  command?: string;
  output: string;
  version?: string;
  updateVersion?: string;
  activeVersion?: string;
  development: boolean;
  available: boolean;
  removable?: boolean;
  loadError?: string;
}
export interface WorkInstallBridge {
  onMenu(listener:(command:"about"|"settings"|"checkUpdate"|"create"|"add")=>void):()=>void;
  state(): Promise<WorkInstallState>;
  checkUpdate(): Promise<WorkInstallState>;
  prepare(): Promise<WorkInstallState>;
  execute(): Promise<WorkInstallState>;
  interrupt(): Promise<WorkInstallState>;
  remove(): Promise<WorkInstallState>;
  restart(): Promise<void>;
  loaded(ok: boolean): Promise<void>;
}
