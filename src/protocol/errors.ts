export const ERROR_CODES = [
  "THUNDERBIRD_NOT_CONNECTED",
  "THUNDERBIRD_TIMEOUT",
  "FOLDER_NOT_FOUND",
  "MESSAGE_NOT_FOUND",
  "UNKNOWN_TAG",
  "PERMISSION_DENIED",
  "ATTACHMENT_TOO_LARGE",
  "BAD_REQUEST",
  "TOOL_DISABLED",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const RETRYABLE = new Set<ErrorCode>(["THUNDERBIRD_NOT_CONNECTED", "THUNDERBIRD_TIMEOUT", "INTERNAL"]);

export class BridgeError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, retryable = RETRYABLE.has(code)) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.retryable = retryable;
  }
}

export function isErrorCode(v: string): v is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(v);
}
