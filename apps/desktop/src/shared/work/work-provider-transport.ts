// 普通 Desktop Work 的 Provider 请求只在 Main 和 Node Worker 的私有管道传递。
export type WorkProviderRequest = {
  providerId: string;
} & (
  | { providerOp: "open"; url: string; headers: [string, string][]; body: string; redirect: RequestRedirect }
  | { providerOp: "pull" | "cancel" }
);

export type WorkProviderReply = {
  providerId: string;
} & (
  | { providerResult: "headers"; status: number; statusText: string; headers: [string, string][]; stream: boolean }
  | { providerResult: "chunk"; data: string }
  | { providerResult: "done" | "error" }
);
