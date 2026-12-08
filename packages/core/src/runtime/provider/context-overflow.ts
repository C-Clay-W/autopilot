/** 仅识别供应商明确的输入超窗错误，并提取可用的 token 缺口。 */
import { AgentSampleError } from "../../internal/lib/llm";

/** 只检查错误类型和消息，避免普通 4xx 或输出上限触发历史裁剪。 */
export function contextOverflowError(status: number | undefined, body: unknown): AgentSampleError | undefined {
  if (status !== undefined && status !== 400 && status !== 413 && status !== 422) return;
  let value = body;
  if (typeof body === "string") {
    try { value = JSON.parse(body); } catch { value = { message: body }; }
  }
  if (!value || typeof value !== "object") return;
  const error = "error" in value ? value.error : value;
  if (!error || typeof error !== "object") return;
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  const fields = error as Record<string, unknown>;
  const outputParameter = ["max_tokens", "max_completion_tokens", "max_output_tokens"].includes(String(fields.param));
  const invalidOutput = /(?:max_(?:completion_|output_)?tokens|output tokens?)[`'"]?\s+(?:(?:is |are )?too (?:large|high)|must be|cannot exceed|exceeds? (?:the )?(?:maximum|allowed))/i.test(message);
  if (outputParameter || invalidOutput) return;

  // HTTP 数值 code 与业务 type 可以并存；输入/窗口计数只在明确超窗错误上使用。
  const explicitCode = [fields.code, fields.type].some(function isOverflow(value) {
    return value === "context_length_exceeded" || value === "exceed_context_size_error";
  });
  const countedInput = /input token count\s*\(([\d,]+)\) exceeds the maximum number of tokens allowed\s*\(([\d,]+)\)/i.exec(message);
  const limit = /maximum context length is ([\d,]+)/i.exec(message);
  const used = /(?:requested |resulted in )([\d,]+) tokens/i.exec(message);
  const explicitMessage = /prompt is too long|input (?:is )?too long|maximum context length exceeded|exceeds? (?:the )?(?:maximum )?context (?:length|window)|too many input tokens/i.test(message);
  if (!explicitCode && !explicitMessage && !countedInput && !(limit && used)) return;

  const pair = countedInput ?? /([\d,]+) tokens?\s*>\s*([\d,]+)/i.exec(message);
  const fromMessage = Number((pair?.[1] ?? used?.[1])?.replace(/,/g, "")) - Number((pair?.[2] ?? limit?.[1])?.replace(/,/g, ""));
  const { n_prompt_tokens: prompt, n_ctx: window } = fields;
  const excess = typeof prompt === "number" && Number.isSafeInteger(prompt) && typeof window === "number" && Number.isSafeInteger(window) && prompt > window && window > 0
    ? prompt - window : fromMessage;
  return new AgentSampleError("模型上下文超过供应商窗口", "CONTEXT_OVERFLOW", undefined, status, undefined, undefined, undefined, Number.isSafeInteger(excess) && excess > 0 ? excess : undefined);
}
