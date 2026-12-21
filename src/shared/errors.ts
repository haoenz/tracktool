import type { ErrorInfo } from "./contracts.js";

export class AppError extends Error {
  readonly code: ErrorInfo["code"];
  constructor(
    code: ErrorInfo["code"],
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AppError";
    this.code = code;
  }
}
