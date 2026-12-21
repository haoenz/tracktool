import type { ErrorInfo } from "../shared/contracts.js";
import { AppError } from "../shared/errors.js";
export { AppError };
export function errorInfo(error: unknown): ErrorInfo {
  if (!(error instanceof AppError))
    return {
      code: "INTERNAL",
      message: "内部错误。",
      exitCode: 1,
    };
  const exitCode =
    error.code === "TOOL"
      ? 2
      : error.code === "PARTIAL"
        ? 3
        : error.code === "CANCELLED"
          ? 130
          : 1;
  return {
    code: error.code,
    message: error.message,
    exitCode,
    ...("reason" in error && typeof error.reason === "string"
      ? { reason: error.reason }
      : {}),
  };
}
export function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AppError("CANCELLED", "操作已取消");
}
