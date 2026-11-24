export type CommandErrorCode =
  | "USAGE"
  | "VALIDATION"
  | "AUTH_REQUIRED"
  | "AUTH_FAILED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "NETWORK"
  | "SERVER"
  | "CONFIRMATION_REQUIRED"
  | "DAEMON_UNAVAILABLE"
  | "PROTOCOL"
  | "NO_WATCH"
  | "TOPIC_UNKNOWN"
  | "NOT_PAGINATED"
  | "PAGINATION_LOOP"
  | "INTERNAL";

export interface CommandErrorOptions {
  code: CommandErrorCode;
  message: string;
  status?: number;
  apiError?: string;
  retryable?: boolean;
  details?: unknown;
  requestId?: string;
}

export class CommandError extends Error {
  readonly code: CommandErrorCode;
  readonly status?: number;
  readonly apiError?: string;
  readonly retryable: boolean;
  readonly details?: unknown;
  readonly requestId?: string;

  constructor(options: CommandErrorOptions) {
    super(options.message);
    this.name = "CommandError";
    this.code = options.code;
    this.status = options.status;
    this.apiError = options.apiError;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
    this.requestId = options.requestId;
  }

  toJSON(): Record<string, unknown> {
    return {
      error: {
        code: this.code,
        status: this.status,
        apiError: this.apiError,
        message: this.message,
        retryable: this.retryable,
        requestId: this.requestId,
        ...(this.details === undefined ? {} : { details: this.details })
      }
    };
  }
}

export function exitCodeFor(error: unknown): number {
  if (!(error instanceof CommandError)) return 1;
  switch (error.code) {
    case "USAGE":
      return 2;
    case "AUTH_REQUIRED":
    case "AUTH_FAILED":
    case "FORBIDDEN":
      return 3;
    case "NOT_FOUND":
      return 4;
    case "CONFLICT":
      return 5;
    case "RATE_LIMITED":
      return 6;
    case "NETWORK":
    case "SERVER":
      return 7;
    case "DAEMON_UNAVAILABLE":
    case "PROTOCOL":
      return 8;
    case "VALIDATION":
    case "CONFIRMATION_REQUIRED":
    case "NO_WATCH":
    case "TOPIC_UNKNOWN":
    case "NOT_PAGINATED":
    case "PAGINATION_LOOP":
      return 9;
    default:
      return 1;
  }
}

export function mapStatus(status: number, body: unknown, headers: Record<string, string>): CommandError {
  const api = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const apiError = typeof api.error === "string" ? api.error : undefined;
  const message =
    typeof api.message === "string"
      ? api.message
      : typeof api.error === "string"
        ? api.error
        : `HTTP ${status}`;
  const requestId = headers["x-request-id"] ?? headers["x-opendex-request-id"];
  const retryable = api.retryable === true || status === 429 || status === 502 || status === 503 || status === 504;
  if (status === 401) {
    return new CommandError({ code: "AUTH_REQUIRED", status, apiError, message, retryable, requestId });
  }
  if (status === 403) {
    return new CommandError({ code: "FORBIDDEN", status, apiError, message, retryable, requestId });
  }
  if (status === 404) {
    return new CommandError({ code: "NOT_FOUND", status, apiError, message, retryable, requestId });
  }
  if (status === 409 || status === 412) {
    return new CommandError({ code: "CONFLICT", status, apiError, message, retryable, requestId });
  }
  if (status === 429) {
    return new CommandError({ code: "RATE_LIMITED", status, apiError, message, retryable, requestId });
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return new CommandError({ code: "VALIDATION", status, apiError, message, retryable, requestId });
  }
  if (status >= 500) {
    return new CommandError({ code: "SERVER", status, apiError, message, retryable, requestId });
  }
  return new CommandError({ code: "NETWORK", status, apiError, message, retryable, requestId });
}
